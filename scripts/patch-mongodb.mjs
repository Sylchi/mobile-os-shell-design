// qnode's stream implementation reports backpressure from Transform.push() even
// when a data listener is flowing, so the official MongoDB driver's
// SizedMessageTransform rejects any response larger than its 16 KiB high-water
// mark (MongoNetworkError: connection closed). The driver only needs the push
// to enqueue the message, so ignore the return value. This patch is idempotent
// and safe under Node.js as well.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = join(root, 'node_modules/mongodb/lib/cmap/connection.js');
if (!existsSync(file)) {
  console.log('patch-mongodb: mongodb not installed, skipping');
  process.exit(0);
}

const oldBlock = `            if (!this.push(message)) {
                // We only subscribe to data events so we should never get backpressure
                // if we do, we do not have the handling for it.
                return callback(new error_1.MongoRuntimeError(\`SizedMessageTransform does not support backpressure\`));
            }`;
const newBlock = `            // qnode compat: push() may report backpressure while the data
            // listener is flowing; the message is still delivered, so ignore it.
            this.push(message);`;

const source = readFileSync(file, 'utf8');
if (source.includes(newBlock)) {
  console.log('patch-mongodb: already applied');
} else if (source.includes(oldBlock)) {
  writeFileSync(file, source.replace(oldBlock, newBlock));
  console.log('patch-mongodb: applied');
} else {
  console.error('patch-mongodb: expected block not found; mongodb version may have changed');
  process.exit(1);
}
