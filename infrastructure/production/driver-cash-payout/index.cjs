'use strict';

const {createPayoutHttp} = require('./http.cjs');
const {handler: runtime} = require('../../../backend/wallet-service/src/driverCashPayoutRuntime.ts');

exports.handler = createPayoutHttp(runtime);
