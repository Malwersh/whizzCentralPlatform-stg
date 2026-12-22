'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const name = 'staging-driver-financial-accept';
const account = '699561669180';
const handler = 'index.financialAcceptanceHandler';
const flag = 'POST_DELIVERY_GOODS_RETURNS_ENABLED';
const permission = 'orders.post_delivery_return_receipt';
const baselineHash = 'Ija9dqQRdzifz0kxxJBYTX8MfAhX70qKWU7pAEegydQ=';
const operations = ['list_post_delivery_returns', 'read_post_delivery_return', 'record_post_delivery_receipt'];

function archive(request) {
  return JSON.parse(execFileSync('python3', [path.join(__dirname, 'quote-release-archive.py')], {
    input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  }));
}

function patchEntry(original) {
  let entry = original;
  const anchors = [];
  function replace(label, before, after) {
    const start = entry.indexOf(before);
    if (start < 0 || entry.indexOf(before, start + before.length) >= 0) {
      throw new Error('Unexpected live anchor: ' + label);
    }
    entry = entry.slice(0, start) + after + entry.slice(start + before.length);
    anchors.push(label);
  }

  replace('capability inventory', '"return_readiness", "return_receipt"],',
    '"return_readiness", "return_receipt", "post_delivery_return_receipt"],');
  replace('implemented capability', '"orders.return_receipt", "menu.read"',
    `"orders.return_receipt", "${permission}", "menu.read"`);
  replace('manager preset exclusion', '"orders.return_receipt"].includes(c12.id)',
    `"orders.return_receipt", "${permission}"].includes(c12.id)`);
  replace('explicit role grant', '"orders.return_receipt": ["BRANCH_MANAGER", "OPERATIONAL_EMPLOYEE"]',
    `"orders.return_receipt": ["BRANCH_MANAGER", "OPERATIONAL_EMPLOYEE"],\n        "${permission}": ["BRANCH_MANAGER", "OPERATIONAL_EMPLOYEE"]`);
  replace('merchant operation registry',
    '  receive_return_remainder: ["orders.return_receipt"]\n});\nvar merchantDevices',
    '  receive_return_remainder: ["orders.return_receipt"],\n' +
      operations.map(op => `  ${op}: ["${permission}"]`).join(',\n') + '\n});\nvar merchantDevices');
  replace('operator explicit permission', 'm8.role === "OPERATIONAL_EMPLOYEE" && grant === "orders.return_receipt"',
    `m8.role === "OPERATIONAL_EMPLOYEE" && ["orders.return_receipt", "${permission}"].includes(grant)`);
  const authority = '  const authority = /* @__PURE__ */ __name(() => authorizeMerchantDeviceException(raw, event), "authority");';
  replace('physical receipt dispatch', authority, authority + `
  if (merchantExceptionGrants[operation3].includes("${permission}")) {
    if (process.env.${flag} !== "true") throw Error("COD_RETURNS_DISABLED");
    const { createPostDeliveryGoodsReturns } = require("./offer-returns-release.cjs");
    return createPostDeliveryGoodsReturns({ db: raw, authorize: async () => {
      const authorization = await authority();
      if (operation3 !== "list_post_delivery_returns") await rollout.order(body.orderId, "DRAIN");
      return authorization;
    } })(operation3, body);
  }`);
  replace('complaint adapter',
    '    return { statusCode: 200, result: await createCustomerOrderComplaintRuntime({ db, cognito, accessToken: event.accessToken, action: event.action }).execute(event.body) };',
    `    const complaintRuntime = process.env.${flag} === "true" ?
      require("./offer-returns-release.cjs").createCustomerOrderComplaintRuntime : createCustomerOrderComplaintRuntime;
    return { statusCode: 200, result: await complaintRuntime({ db, cognito, accessToken: event.accessToken, action: event.action }).execute(event.body) };`);
  replace('cash adapter',
    '  return (init_customerCashRuntime266(), __toCommonJS(customerCashRuntime266_exports)).createCustomerCashRuntime({ db, cognito, accessToken, action }).execute(body);',
    `  const cashRuntime = process.env.${flag} === "true" ?
    require("./offer-returns-release.cjs").createCustomerCashRuntime :
    (init_customerCashRuntime266(), __toCommonJS(customerCashRuntime266_exports)).createCustomerCashRuntime;
  return cashRuntime({ db, cognito, accessToken, action }).execute(body);`);
  const errors = ['POST_DELIVERY_RETURN_FORBIDDEN', 'POST_DELIVERY_RETURN_INVALID',
    'POST_DELIVERY_RETURN_UNAVAILABLE', 'POST_DELIVERY_RETURN_CONFLICT', 'REFUND_GOODS_RECEIPT_REQUIRED',
    'GOODS_RETURN_REQUIRES_NON_CASH_CORRECTION', 'GOODS_UNIT_REFUND_REVIEW_REQUIRED'];
  replace('receipt and refund error codes',
    '    const allowed6 = ["DRIVER_QUALITY_REVIEW_CONFLICT",',
    `    const allowed6 = [${errors.map(JSON.stringify).join(', ')}, "DRIVER_QUALITY_REVIEW_CONFLICT",`);
  return { entry, anchors };
}

function prepare({ rollback, output, dependencies }) {
  const metadata = JSON.parse(fs.readFileSync(path.join(rollback, 'metadata.json'), 'utf8'));
  if (metadata.FunctionArn !== `arn:aws:lambda:us-east-1:${account}:function:${name}` ||
      metadata.CodeSha256 !== baselineHash || metadata.Handler !== handler ||
      metadata.Runtime !== 'nodejs22.x' || !metadata.RevisionId) {
    throw new Error('Expected reviewed Staging financial Lambda snapshot');
  }
  const source = path.join(rollback, 'deployed.zip');
  const original = Buffer.from(archive({
    mode: 'read', source, expectedCodeSha256: baselineHash, name: 'index.js',
  }).base64, 'base64').toString('utf8');
  const { entry, anchors } = patchEntry(original);
  fs.mkdirSync(output, { mode: 0o700 });
  const index = path.join(output, 'index.js');
  const runtime = path.join(output, 'offer-returns-release.cjs');
  const esbuild = require(path.join(dependencies, 'esbuild'));
  esbuild.buildSync({
    stdin: {
      contents: [
        'export { createPostDeliveryGoodsReturns } from "./postDeliveryGoodsReturn";',
        'export { createCustomerCashRuntime } from "./customerCashRuntime266";',
        'export { createCustomerOrderComplaintRuntime } from "./customerOrderComplaintRuntime341";',
      ].join('\n'),
      resolveDir: path.resolve(__dirname, '../backend/wallet-service/src'),
      loader: 'ts',
    },
    nodePaths: [dependencies], bundle: true, platform: 'node', format: 'cjs',
    target: 'node22', outfile: runtime,
  });
  fs.writeFileSync(index, entry);
  for (const filename of [index, runtime]) execFileSync(process.execPath, ['--check', filename]);
  const destination = path.join(output, name + '.zip');
  const result = archive({
    mode: 'overlay', source, destination, expectedCodeSha256: baselineHash,
    replacements: { 'index.js': index }, additions: { 'offer-returns-release.cjs': runtime },
  });
  const manifest = {
    name, handler, account, baseCodeSha256: baselineHash, baseRevisionId: metadata.RevisionId,
    runtimeSha256: createHash('sha256').update(fs.readFileSync(runtime)).digest('hex'),
    editedAnchors: anchors, requiredFlag: flag, status: 'local-candidate', ...result,
  };
  fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (require.main === module) {
  const [rollback, output, dependencies] = process.argv.slice(2).map(x => path.resolve(x));
  console.log(JSON.stringify(prepare({ rollback, output, dependencies })));
}
