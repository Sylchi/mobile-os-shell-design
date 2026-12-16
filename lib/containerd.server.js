import { std } from './quickjs.manifest.js';
/**
 * containerd API client.
 *
 * containerd is gRPC-only. `lib/grpc.client.js` provides the transport and
 * `lib/protobuf.js` the wire codec; this module holds the handful of message
 * schemas the shell needs. It is the control-plane path for replacing the
 * Docker daemon: list namespaces, containers, tasks and images, then signal,
 * pause, resume and delete them without a CLI or a Docker socket.
 *
 * What containerd does not provide is Docker's metadata. Docker keeps names,
 * compose labels, port mappings and logs in its own database and log files;
 * containerd only stores the OCI spec and the image reference. When orbitd
 * starts owning workloads directly it should write its own
 * `orbit.*` labels into the container record, which this client exposes.
 */
import { exists as existsSync } from './quickjs.manifest.js';
import {
  anyField,
  decodeMessage,
  int64Field,
  mapField,
  messageField,
  messagesField,
  stringField,
  timestampField,
  varintField,
  Writer,
} from './protobuf.js';
import { GrpcError, unary } from './grpc.client.js';
function concatBytes(chunks){ let n=0; for(const c of chunks) n+=c.length; const o=new Uint8Array(n); let off=0; for(const c of chunks){ o.set(c instanceof Uint8Array?c:new Uint8Array(c),off); off+=c.length; } return o; }

const SOCKET = (std.getenv('CONTAINERD_SOCKET')) ?? '/run/containerd/containerd.sock';
const DEFAULT_NAMESPACE = (std.getenv('CONTAINERD_NAMESPACE')) ?? 'moby';

const SERVICES = {
  version: 'containerd.services.version.v1.Version',
  namespaces: 'containerd.services.namespaces.v1.Namespaces',
  containers: 'containerd.services.containers.v1.Containers',
  tasks: 'containerd.services.tasks.v1.Tasks',
  images: 'containerd.services.images.v1.Images',
};

/** Task states from `containerd.v1.types.Status`. */
const TASK_STATE = ['unknown', 'created', 'running', 'exited', 'paused', 'pausing'];

/** An error the route layer can translate into an HTTP response. */
export class ContainerdError extends Error {
  constructor(message, code = 'CONTAINERD_FAILED', status = 0) {
    super(message);
    this.name = 'ContainerdError';
    this.code = code;
    this.status = status;
  }
}

/** Map a gRPC failure onto a stable shell error code. */
function wrap(error) {
  if (error instanceof ContainerdError) return error;
  if (!(error instanceof GrpcError)) {
    return new ContainerdError(error?.message ?? 'The containerd request failed.', 'CONTAINERD_FAILED');
  }
  const code =
    error.code === 5
      ? 'NOT_FOUND'
      : error.code === 3 || error.code === 9
        ? 'BAD_REQUEST'
        : error.code === 7 || error.code === 14
          ? 'CONTAINERD_UNAVAILABLE'
          : 'CONTAINERD_FAILED';
  return new ContainerdError(error.message, code);
}

/**
 * One unary call in a namespace.
 * @param {keyof typeof SERVICES} service
 * @param {string} method
 * @param {Buffer} [request]
 * @param {{namespace?: string, timeout?: number}} [options]
 * @returns {Promise<Buffer>}
 */
async function call(service, method, request, { namespace = DEFAULT_NAMESPACE, timeout = 8000 } = {}) {
  try {
    return await unary({
      socketPath: SOCKET,
      service: SERVICES[service],
      method,
      request,
      metadata: namespace ? { 'containerd-namespace': namespace } : undefined,
      timeout,
    });
  } catch (error) {
    throw wrap(error);
  }
}

/* ------------------------------------------------------------------ */
/* decoders                                                            */
/* ------------------------------------------------------------------ */

function decodeContainer(message) {
  const runtime = messageField(message, 4);
  const spec = anyField(message, 5);
  let oci = null;
  if (spec?.typeUrl?.endsWith('/Spec') && spec.value?.length) {
    try {
      oci = JSON.parse(spec.value.toString('utf8'));
    } catch {
      oci = null;
    }
  }
  return {
    id: stringField(message, 1),
    labels: mapField(message, 2),
    image: stringField(message, 3),
    runtime: runtime ? stringField(runtime, 1) : null,
    snapshotter: stringField(message, 7),
    snapshotKey: stringField(message, 6),
    sandbox: stringField(message, 11),
    created: timestampField(message, 8),
    updated: timestampField(message, 9),
    command: Array.isArray(oci?.process?.args) ? oci.process.args : [],
    hostname: typeof oci?.hostname === 'string' ? oci.hostname : null,
    annotations: oci?.annotations ?? {},
  };
}

function decodeTask(message) {
  // Docker's containerd integration puts the container id in `id` and leaves
  // `container_id` empty, so accept either.
  const id = stringField(message, 1) || stringField(message, 2);
  const exitedAt = timestampField(message, 10);
  return {
    id,
    pid: varintField(message, 3),
    status: varintField(message, 4),
    state: TASK_STATE[varintField(message, 4)] ?? 'unknown',
    exitStatus: int64Field(message, 9),
    exitedAt,
  };
}

function decodeImage(message) {
  const target = messageField(message, 3);
  return {
    name: stringField(message, 1),
    labels: mapField(message, 2),
    digest: target ? stringField(target, 2) : null,
    mediaType: target ? stringField(target, 1) : null,
    manifestSize: target ? int64Field(target, 3) : 0,
    created: timestampField(message, 7) ?? timestampField(message, 8),
  };
}

/* ------------------------------------------------------------------ */
/* requests                                                            */
/* ------------------------------------------------------------------ */

/** Empty message. */
const EMPTY = new Uint8Array(0);

/** `ListContainersRequest{ repeated string filters = 1 }`. */
function listRequest(filters = []) {
  const writer = new Writer();
  for (const filter of filters) writer.string(1, filter);
  return writer.finish();
}

/** `KillRequest{ container_id = 1, exec_id = 2, signal = 3, all = 4 }`. */
function killRequest(id, signal, { execId = '', all = false } = {}) {
  return new Writer()
    .string(1, id)
    .string(2, execId)
    .uint32(3, signal)
    .bool(4, all)
    .finish();
}

/** A single string field at number 1 (`DeleteTaskRequest`, `PauseTaskRequest`). */
function idRequest(id) {
  return new Writer().string(1, id).finish();
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Ping containerd and summarise the runtime.
 * @returns {Promise<Object>}
 */
export async function containerdStatus() {
  if (!existsSync(SOCKET)) {
    throw new ContainerdError(
      `The containerd socket ${SOCKET} does not exist.`,
      'CONTAINERD_UNAVAILABLE',
    );
  }
  const versionMessage = decodeMessage(
    await call('version', 'Version', EMPTY, { namespace: null, timeout: 4000 }),
  );
  const namespaces = await listNamespaces();
  const summary = [];
  for (const namespace of namespaces) {
    const [containers, images] = await Promise.all([
      listContainers(namespace.name).catch(() => []),
      listImages(namespace.name).catch(() => []),
    ]);
    summary.push({
      name: namespace.name,
      labels: namespace.labels,
      containers: containers.length,
      running: containers.filter((row) => row.state === 'running').length,
      images: images.length,
    });
  }
  return {
    ok: true,
    socket: SOCKET,
    namespace: DEFAULT_NAMESPACE,
    version: stringField(versionMessage, 1) || null,
    revision: stringField(versionMessage, 2) || null,
    namespaces: summary,
  };
}

/**
 * Namespaces known to containerd.
 * @returns {Promise<Array<{name: string, labels: Object}>>}
 */
export async function listNamespaces() {
  const message = decodeMessage(
    await call('namespaces', 'List', EMPTY, { namespace: null, timeout: 4000 }),
  );
  return messagesField(message, 1)
    .map((row) => ({ name: stringField(row, 1), labels: mapField(row, 2) }))
    .filter((row) => row.name);
}

/**
 * Containers in one namespace, joined with their task state.
 * @param {string} [namespace]
 * @returns {Promise<Array<Object>>}
 */
export async function listContainers(namespace = DEFAULT_NAMESPACE) {
  const [containerMessage, taskMessage] = await Promise.all([
    call('containers', 'List', listRequest(), { namespace }),
    call('tasks', 'List', EMPTY, { namespace }).catch(() => null),
  ]);
  const tasks = new Map();
  if (taskMessage) {
    for (const task of messagesField(decodeMessage(taskMessage), 1).map(decodeTask)) {
      if (task.id) tasks.set(task.id, task);
    }
  }
  return messagesField(decodeMessage(containerMessage), 1)
    .map(decodeContainer)
    .map((container) => {
      const task = tasks.get(container.id) ?? null;
      return {
        ...container,
        namespace,
        shortId: container.id.slice(0, 12),
        // containerd has no container name field. Orbit-managed workloads
        // should set `orbit.name`; Docker-managed ones fall back to the id.
        name:
          container.labels['orbit.name'] ??
          container.labels['com.docker.compose.service'] ??
          container.id.slice(0, 12),
        // Containers without a task have never been started (or were deleted),
        // which is the same shape Docker calls "created" or "exited".
        state: task?.state ?? 'stopped',
        pid: task?.pid ?? null,
        exitStatus: task?.exitStatus ?? null,
        exitedAt: task?.exitedAt ?? null,
        project: container.labels['com.docker.compose.project'] ?? container.labels['orbit.project'] ?? null,
        service: container.labels['com.docker.compose.service'] ?? container.labels['orbit.service'] ?? null,
      };
    })
    .sort((a, b) => String(a.created ?? '').localeCompare(String(b.created ?? '')));
}

/**
 * One container with its task and OCI details.
 * @param {string} id
 * @param {string} [namespace]
 * @returns {Promise<Object>}
 */
export async function getContainer(id, namespace = DEFAULT_NAMESPACE) {
  const message = decodeMessage(
    await call('containers', 'Get', idRequest(id), { namespace }),
  );
  const container = decodeContainer(messageField(message, 1) ?? new Map());
  const taskMessage = await call('tasks', 'List', EMPTY, { namespace }).catch(() => null);
  const task = taskMessage
    ? messagesField(decodeMessage(taskMessage), 1)
        .map(decodeTask)
        .find((row) => row.id === id) ?? null
    : null;
  return {
    ...container,
    namespace,
    shortId: container.id.slice(0, 12),
    state: task?.state ?? 'stopped',
    pid: task?.pid ?? null,
    exitStatus: task?.exitStatus ?? null,
    exitedAt: task?.exitedAt ?? null,
  };
}

/**
 * Images in one namespace.
 * @param {string} [namespace]
 * @returns {Promise<Array<Object>>}
 */
export async function listImages(namespace = DEFAULT_NAMESPACE) {
  const message = decodeMessage(await call('images', 'List', listRequest(), { namespace }));
  return messagesField(message, 1).map(decodeImage).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Send a Unix signal to a task.
 * @param {string} id
 * @param {number} signal
 * @param {{namespace?: string, all?: boolean}} [options]
 * @returns {Promise<{id: string, signal: number}>}
 */
export async function signalTask(id, signal, { namespace = DEFAULT_NAMESPACE, all = false } = {}) {
  await call('tasks', 'Kill', killRequest(id, signal, { all }), { namespace });
  return { id, signal };
}

/** Pause (freeze) a task. */
export async function pauseTask(id, namespace = DEFAULT_NAMESPACE) {
  await call('tasks', 'Pause', idRequest(id), { namespace });
  return { id, action: 'pause' };
}

/** Resume a paused task. */
export async function resumeTask(id, namespace = DEFAULT_NAMESPACE) {
  await call('tasks', 'Resume', idRequest(id), { namespace });
  return { id, action: 'unpause' };
}

/**
 * Kill and reap a task, then delete its container metadata.
 * @param {string} id
 * @param {{namespace?: string, keepContainer?: boolean}} [options]
 * @returns {Promise<{id: string, action: string}>}
 */
export async function deleteContainer(id, { namespace = DEFAULT_NAMESPACE, keepContainer = false } = {}) {
  await call('tasks', 'Delete', idRequest(id), { namespace }).catch((error) => {
    // A task that was never created is already gone; a busy task is not.
    if (error.code !== 'NOT_FOUND') throw error;
  });
  if (!keepContainer) {
    await call('containers', 'Delete', idRequest(id), { namespace }).catch((error) => {
      // Docker may have reaped the record already; deleting it twice is fine.
      if (error.code !== 'NOT_FOUND') throw error;
    });
  }
  return { id, action: keepContainer ? 'delete-task' : 'delete' };
}

/**
 * Small action vocabulary shared by the Docker and containerd routes.
 *
 * `restart` is intentionally absent: containerd has no restart verb. The OCI
 * spec is stored on the container record, so a restart needs a snapshot mount
 * and a fresh task, which belongs in the workload manager rather than here.
 */
export async function containerdAction(id, action, { namespace = DEFAULT_NAMESPACE } = {}) {
  if (!id) throw new ContainerdError('A container id is required.', 'BAD_REQUEST');
  switch (action) {
    case 'stop':
      return signalTask(id, 15, { namespace });
    case 'kill':
      return signalTask(id, 9, { namespace });
    case 'pause':
      return pauseTask(id, namespace);
    case 'unpause':
      return resumeTask(id, namespace);
    case 'delete':
      return deleteContainer(id, { namespace });
    default:
      throw new ContainerdError(`Unknown containerd action "${action}".`, 'BAD_ACTION');
  }
}

/** Exposed for tests: decode helpers without a socket. */
export const _internal = { decodeContainer, decodeTask, decodeImage, listRequest, killRequest };
