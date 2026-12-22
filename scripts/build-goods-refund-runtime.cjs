'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'backend/staff-service/goods-refund-runtime.js');
const {buildSync} = require('../backend/wallet-service/node_modules/esbuild');
const [bundle] = buildSync({
  absWorkingDir: root,
  entryPoints: ['backend/wallet-service/src/orderGoodsDiscountRefund.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  external: ['@aws-sdk/*'],
  logLevel: 'warning',
  write: false,
}).outputFiles;
if (process.argv.includes('--check')) {
  if (!fs.readFileSync(output).equals(bundle.contents)) throw Error('GOODS_REFUND_RUNTIME_DRIFT');
} else {
  fs.writeFileSync(output, bundle.contents);
}
