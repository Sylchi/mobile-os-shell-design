#!/usr/bin/env node
import { std } from '../../lib/quickjs.manifest.js';
const { spawnSync } = require('child_process');
const r = spawnSync('psql', ['-h', '127.0.0.1', '-U', 'world', '-d', 'world', '-t', '-A', "-F|",
  '-c', "select e.name,e.kind,ST_X(p.geom),ST_Y(p.geom) from world.position p join world.entity e on e.id=p.entity_id limit 2"], { stdio: 'inherit' });
std.exit(r.status == null ? 1 : r.status);
