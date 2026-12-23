#!/bin/sh
set -eu
CDPATH='' cd "$(dirname "$0")"
umask 077

exec node --input-type=module - --nickname '以冠之名' <<'NODE'
import { createAccess } from './src/access.js';
import { startNode } from './src/node.js';

const pub = process.env.ADMIN_PUB || '';
const cfg = {
  self: { id: 'c-2999', host: '0.0.0.0', port: 2999 },
  peers: [],
  tls: true,
  feed: { gateway: true },
  access: { admin: pub ? [pub] : [], feedPolicy: 'authenticated' },
};

if (pub && !createAccess(cfg).allow('admin', pub)) {
  console.error('ADMIN_PUB 必须是完整的 Ed25519 公钥（32 字节，标准 Base64）。');
  process.exit(1);
}

await startNode({ cfg });
console.log('以冠之名 | https://localhost:2999');
console.log(pub ? '已配置全局管理员。' : '尚未授权管理员。首次登录后，将 p2p_id_pub 作为 ADMIN_PUB 重新启动。');
NODE
