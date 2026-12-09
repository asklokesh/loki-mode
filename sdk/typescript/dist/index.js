"use strict";
/**
 * Loki Mode SDK - Public API
 *
 * loki-mode-sdk - TypeScript/Node.js SDK for the Loki Mode Control Plane API.
 *
 * Usage:
 *   import { AutonomiClient } from 'loki-mode-sdk';
 *   // Defaults: LOKI_CONTROL_URL, else http://127.0.0.1:47821 (the Control Plane); token: LOKI_CONTROL_TOKEN.
 *   const client = new AutonomiClient();
 *   const runs = await client.listRuns();
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.NotAvailableOnControlPlaneError = exports.NotFoundError = exports.ForbiddenError = exports.AuthenticationError = exports.AutonomiError = exports.defaultBaseUrl = exports.DEFAULT_BASE_URL = exports.AutonomiClient = void 0;
// Main client
var client_js_1 = require("./client.js");
Object.defineProperty(exports, "AutonomiClient", { enumerable: true, get: function () { return client_js_1.AutonomiClient; } });
Object.defineProperty(exports, "DEFAULT_BASE_URL", { enumerable: true, get: function () { return client_js_1.DEFAULT_BASE_URL; } });
Object.defineProperty(exports, "defaultBaseUrl", { enumerable: true, get: function () { return client_js_1.defaultBaseUrl; } });
// Errors
var errors_js_1 = require("./errors.js");
Object.defineProperty(exports, "AutonomiError", { enumerable: true, get: function () { return errors_js_1.AutonomiError; } });
Object.defineProperty(exports, "AuthenticationError", { enumerable: true, get: function () { return errors_js_1.AuthenticationError; } });
Object.defineProperty(exports, "ForbiddenError", { enumerable: true, get: function () { return errors_js_1.ForbiddenError; } });
Object.defineProperty(exports, "NotFoundError", { enumerable: true, get: function () { return errors_js_1.NotFoundError; } });
Object.defineProperty(exports, "NotAvailableOnControlPlaneError", { enumerable: true, get: function () { return errors_js_1.NotAvailableOnControlPlaneError; } });
//# sourceMappingURL=index.js.map