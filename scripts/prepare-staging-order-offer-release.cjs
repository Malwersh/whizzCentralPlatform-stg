'use strict';

// Prepare a narrow OrderService update from the verified Staging rollback archive.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');

const [rollbackDir, outputDir, esbuildPath] = process.argv.slice(2);
if (![rollbackDir, outputDir, esbuildPath].every(value => value && path.isAbsolute(value))) {
  throw Error('Provide absolute paths for the rollback directory, output directory, and esbuild package');
}
const configuration = JSON.parse(fs.readFileSync(path.join(rollbackDir, 'configuration.json')));
if (configuration.FunctionName !== 'OrderService-staging' || configuration.Handler !== 'dist/index.handler') {
  throw Error('UNEXPECTED_STAGING_BASE');
}
const source = path.join(rollbackDir, 'deployed.zip');
const expectedCodeSha256 = configuration.CodeSha256;
const archiveTool = path.join(__dirname, 'quote-release-archive.py');
function archive(request) {
  return JSON.parse(execFileSync('python3', [archiveTool], {
    input: JSON.stringify({source, expectedCodeSha256, ...request}),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }));
}

const handlerEntry = 'dist/index.js';
const handler = Buffer.from(archive({mode: 'read', name: handlerEntry}).base64, 'base64').toString('utf8');
const moduleMarker = '// backend/order-service/src/offerUsageRelease.ts\n';
const nextMarker = '// backend/order-service/src/orderCancellationService.ts\n';
const start = handler.indexOf(moduleMarker);
const end = handler.indexOf(nextMarker, start + moduleMarker.length);
if (start < 0 || end < 0 || handler.lastIndexOf(moduleMarker) !== start ||
    !handler.slice(start, end).includes('__name(prepareOfferUsageRelease, "prepareOfferUsageRelease");') ||
    !handler.slice(end).includes('await prepareOfferUsageRelease(docClient, originalOrder, updates.canceledAt)')) {
  throw Error('STAGING_HANDLER_LAYOUT_CHANGED');
}
const offerRelease = require(esbuildPath).buildSync({
  entryPoints: [path.resolve(__dirname, '../backend/order-service/src/offerUsageRelease.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  external: ['@aws-sdk/lib-dynamodb'],
  write: false,
}).outputFiles[0].contents;
// Preserve the line offsets of all subsequent sections of the deployed bundle.
const oldLineCount = handler.slice(start, end).split('\n').length - 1;
const newSection = moduleMarker +
  'var { offerUsageOrderFence, prepareOfferUsageRelease } = require("./offerUsageRelease.js");\n';
const newLineCount = newSection.split('\n').length - 1;
const patchedHandler = handler.slice(0, start) + newSection +
  '\n'.repeat(oldLineCount - newLineCount) + handler.slice(end);

fs.mkdirSync(outputDir, {recursive: true});
const patched = path.join(outputDir, 'index.js');
const release = path.join(outputDir, 'offerUsageRelease.js');
fs.writeFileSync(patched, patchedHandler, {flag: 'wx'});
fs.writeFileSync(release, offerRelease, {flag: 'wx'});
for (const file of [patched, release]) execFileSync(process.execPath, ['--check', file]);

const result = archive({
  mode: 'patch',
  destination: path.join(outputDir, 'OrderService-staging.zip'),
  replacements: {[handlerEntry]: patched},
  additions: {'dist/offerUsageRelease.js': release},
});
const manifest = {
  functionName: configuration.FunctionName,
  handler: configuration.Handler,
  baseRevisionId: configuration.RevisionId,
  baseCodeSha256: expectedCodeSha256,
  baseHandlerSha256: createHash('sha256').update(handler).digest('hex'),
  ...result,
};
fs.writeFileSync(path.join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify(manifest));
