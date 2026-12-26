import { createRequire as __dshCreateRequire } from 'node:module';
const require = __dshCreateRequire(import.meta.url);
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});
var __commonJS = (cb, mod) => function __require2() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/constants.js
var require_constants = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/constants.js"(exports, module) {
    "use strict";
    var BINARY_TYPES = ["nodebuffer", "arraybuffer", "fragments"];
    var hasBlob = typeof Blob !== "undefined";
    if (hasBlob) BINARY_TYPES.push("blob");
    module.exports = {
      BINARY_TYPES,
      CLOSE_TIMEOUT: 3e4,
      EMPTY_BUFFER: Buffer.alloc(0),
      GUID: "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
      hasBlob,
      kForOnEventAttribute: Symbol("kIsForOnEventAttribute"),
      kListener: Symbol("kListener"),
      kStatusCode: Symbol("status-code"),
      kWebSocket: Symbol("websocket"),
      NOOP: () => {
      }
    };
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/buffer-util.js
var require_buffer_util = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/buffer-util.js"(exports, module) {
    "use strict";
    var { websocketMask, websocketUnmask } = __require("http");
    var {
      types: { isAnyArrayBuffer }
    } = __require("util");
    var { EMPTY_BUFFER } = require_constants();
    var FastBuffer = Buffer[Symbol.species];
    function concat(list, totalLength) {
      if (list.length === 0) return EMPTY_BUFFER;
      if (list.length === 1) return list[0];
      const target = Buffer.allocUnsafe(totalLength);
      let offset = 0;
      for (let i = 0; i < list.length; i++) {
        const buf = list[i];
        target.set(buf, offset);
        offset += buf.length;
      }
      if (offset < totalLength) {
        return new FastBuffer(target.buffer, target.byteOffset, offset);
      }
      return target;
    }
    function _mask(source, mask, output, offset, length) {
      for (let i = 0; i < length; i++) {
        output[offset + i] = source[i] ^ mask[i & 3];
      }
    }
    function _unmask(buffer, mask) {
      for (let i = 0; i < buffer.length; i++) {
        buffer[i] ^= mask[i & 3];
      }
    }
    function toArrayBuffer(buf) {
      if (buf.length === buf.buffer.byteLength) {
        return buf.buffer;
      }
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
    }
    function toBuffer(data) {
      toBuffer.readOnly = true;
      if (Buffer.isBuffer(data)) return data;
      let buf;
      if (isAnyArrayBuffer(data)) {
        buf = new FastBuffer(data);
      } else if (ArrayBuffer.isView(data)) {
        buf = new FastBuffer(data.buffer, data.byteOffset, data.byteLength);
      } else {
        buf = Buffer.from(data);
        toBuffer.readOnly = false;
      }
      return buf;
    }
    module.exports = {
      concat,
      mask: _mask,
      toArrayBuffer,
      toBuffer,
      unmask: _unmask
    };
    if (websocketMask) {
      module.exports.mask = function(source, mask, output, offset, length) {
        if (length < 24) _mask(source, mask, output, offset, length);
        else websocketMask(source, mask, output, offset, length);
      };
      module.exports.unmask = function(buffer, mask) {
        if (buffer.length < 24) _unmask(buffer, mask);
        else websocketUnmask(buffer, mask);
      };
    } else if (!process.env.WS_NO_BUFFER_UTIL) {
      try {
        const bufferUtil = __require("bufferutil");
        module.exports.mask = function(source, mask, output, offset, length) {
          if (length < 48) _mask(source, mask, output, offset, length);
          else bufferUtil.mask(source, mask, output, offset, length);
        };
        module.exports.unmask = function(buffer, mask) {
          if (buffer.length < 32) _unmask(buffer, mask);
          else bufferUtil.unmask(buffer, mask);
        };
      } catch (e) {
      }
    }
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/limiter.js
var require_limiter = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/limiter.js"(exports, module) {
    "use strict";
    var kDone = Symbol("kDone");
    var kRun = Symbol("kRun");
    var Limiter = class {
      /**
       * Creates a new `Limiter`.
       *
       * @param {Number} [concurrency=Infinity] The maximum number of jobs allowed
       *     to run concurrently
       */
      constructor(concurrency) {
        this[kDone] = () => {
          this.pending--;
          this[kRun]();
        };
        this.concurrency = concurrency || Infinity;
        this.jobs = [];
        this.pending = 0;
      }
      /**
       * Adds a job to the queue.
       *
       * @param {Function} job The job to run
       * @public
       */
      add(job) {
        this.jobs.push(job);
        this[kRun]();
      }
      /**
       * Removes a job from the queue and runs it if possible.
       *
       * @private
       */
      [kRun]() {
        if (this.pending === this.concurrency) return;
        if (this.jobs.length) {
          const job = this.jobs.shift();
          this.pending++;
          job(this[kDone]);
        }
      }
    };
    module.exports = Limiter;
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/permessage-deflate.js
var require_permessage_deflate = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/permessage-deflate.js"(exports, module) {
    "use strict";
    var zlib = __require("zlib");
    var bufferUtil = require_buffer_util();
    var Limiter = require_limiter();
    var { kStatusCode } = require_constants();
    var FastBuffer = Buffer[Symbol.species];
    var TRAILER = Buffer.from([0, 0, 255, 255]);
    var kPerMessageDeflate = Symbol("permessage-deflate");
    var kTotalLength = Symbol("total-length");
    var kCallback = Symbol("callback");
    var kBuffers = Symbol("buffers");
    var kError = Symbol("error");
    var windowBitsRegex = /^(?:[89]|1[0-5])$/;
    var zlibLimiter;
    var PerMessageDeflate2 = class {
      /**
       * Creates a PerMessageDeflate instance.
       *
       * @param {Object} [options] Configuration options
       * @param {(Boolean|Number)} [options.clientMaxWindowBits] Advertise support
       *     for, or request, a custom client window size
       * @param {Boolean} [options.clientNoContextTakeover=false] Advertise/
       *     acknowledge disabling of client context takeover
       * @param {Number} [options.concurrencyLimit=10] The number of concurrent
       *     calls to zlib
       * @param {Boolean} [options.isServer=false] Create the instance in either
       *     server or client mode
       * @param {Number} [options.maxPayload=0] The maximum allowed message length
       * @param {(Boolean|Number)} [options.serverMaxWindowBits] Request/confirm the
       *     use of a custom server window size
       * @param {Boolean} [options.serverNoContextTakeover=false] Request/accept
       *     disabling of server context takeover
       * @param {Number} [options.threshold=1024] Size (in bytes) below which
       *     messages should not be compressed if context takeover is disabled
       * @param {Object} [options.zlibDeflateOptions] Options to pass to zlib on
       *     deflate
       * @param {Object} [options.zlibInflateOptions] Options to pass to zlib on
       *     inflate
       */
      constructor(options) {
        this._options = options || {};
        this._threshold = this._options.threshold !== void 0 ? this._options.threshold : 1024;
        this._maxPayload = this._options.maxPayload | 0;
        this._isServer = !!this._options.isServer;
        this._deflate = null;
        this._inflate = null;
        this.params = null;
        if (!zlibLimiter) {
          const concurrency = this._options.concurrencyLimit !== void 0 ? this._options.concurrencyLimit : 10;
          zlibLimiter = new Limiter(concurrency);
        }
      }
      /**
       * @type {String}
       */
      static get extensionName() {
        return "permessage-deflate";
      }
      /**
       * Create an extension negotiation offer.
       *
       * @return {Object} Extension parameters
       * @public
       */
      offer() {
        const params = {};
        if (this._options.serverNoContextTakeover) {
          params.server_no_context_takeover = true;
        }
        if (this._options.clientNoContextTakeover) {
          params.client_no_context_takeover = true;
        }
        if (this._options.serverMaxWindowBits) {
          params.server_max_window_bits = this._options.serverMaxWindowBits;
        }
        if (this._options.clientMaxWindowBits) {
          params.client_max_window_bits = this._options.clientMaxWindowBits;
        } else if (this._options.clientMaxWindowBits == null) {
          params.client_max_window_bits = true;
        }
        return params;
      }
      /**
       * Accept an extension negotiation offer/response.
       *
       * @param {Array} configurations The extension negotiation offers/response
       * @return {Object} Accepted configuration
       * @public
       */
      accept(configurations) {
        configurations = this.normalizeParams(configurations);
        this.params = this._isServer ? this.acceptAsServer(configurations) : this.acceptAsClient(configurations);
        return this.params;
      }
      /**
       * Releases all resources used by the extension.
       *
       * @public
       */
      cleanup() {
        if (this._inflate) {
          this._inflate.close();
          this._inflate = null;
        }
        if (this._deflate) {
          const callback = this._deflate[kCallback];
          this._deflate.close();
          this._deflate = null;
          if (callback) {
            callback(
              new Error(
                "The deflate stream was closed while data was being processed"
              )
            );
          }
        }
      }
      /**
       *  Accept an extension negotiation offer.
       *
       * @param {Array} offers The extension negotiation offers
       * @return {Object} Accepted configuration
       * @private
       */
      acceptAsServer(offers) {
        const opts = this._options;
        const accepted = offers.find((params) => {
          if (opts.serverNoContextTakeover === false && params.server_no_context_takeover || params.server_max_window_bits && (opts.serverMaxWindowBits === false || typeof opts.serverMaxWindowBits === "number" && opts.serverMaxWindowBits > params.server_max_window_bits) || typeof opts.clientMaxWindowBits === "number" && (typeof params.client_max_window_bits === "number" ? opts.clientMaxWindowBits > params.client_max_window_bits : !params.client_max_window_bits)) {
            return false;
          }
          return true;
        });
        if (!accepted) {
          throw new Error("None of the extension offers can be accepted");
        }
        if (opts.serverNoContextTakeover) {
          accepted.server_no_context_takeover = true;
        }
        if (opts.clientNoContextTakeover) {
          accepted.client_no_context_takeover = true;
        }
        if (typeof opts.serverMaxWindowBits === "number") {
          accepted.server_max_window_bits = opts.serverMaxWindowBits;
        }
        if (typeof opts.clientMaxWindowBits === "number") {
          accepted.client_max_window_bits = opts.clientMaxWindowBits;
        } else if (accepted.client_max_window_bits === true || opts.clientMaxWindowBits === false) {
          delete accepted.client_max_window_bits;
        }
        return accepted;
      }
      /**
       * Accept the extension negotiation response.
       *
       * @param {Array} response The extension negotiation response
       * @return {Object} Accepted configuration
       * @private
       */
      acceptAsClient(response) {
        const params = response[0];
        if (this._options.clientNoContextTakeover === false && params.client_no_context_takeover) {
          throw new Error('Unexpected parameter "client_no_context_takeover"');
        }
        if (!params.client_max_window_bits) {
          if (typeof this._options.clientMaxWindowBits === "number") {
            params.client_max_window_bits = this._options.clientMaxWindowBits;
          }
        } else if (this._options.clientMaxWindowBits === false || typeof this._options.clientMaxWindowBits === "number" && params.client_max_window_bits > this._options.clientMaxWindowBits) {
          throw new Error(
            'Unexpected or invalid parameter "client_max_window_bits"'
          );
        }
        return params;
      }
      /**
       * Normalize parameters.
       *
       * @param {Array} configurations The extension negotiation offers/response
       * @return {Array} The offers/response with normalized parameters
       * @private
       */
      normalizeParams(configurations) {
        configurations.forEach((params) => {
          Object.keys(params).forEach((key) => {
            let value = params[key];
            if (value.length > 1) {
              throw new Error(`Parameter "${key}" must have only a single value`);
            }
            value = value[0];
            if (key === "client_max_window_bits") {
              if (value !== true) {
                if (!windowBitsRegex.test(value)) {
                  throw new TypeError(
                    `Invalid value for parameter "${key}": ${value}`
                  );
                }
                value = +value;
              } else if (!this._isServer) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
            } else if (key === "server_max_window_bits") {
              if (!windowBitsRegex.test(value)) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
              value = +value;
            } else if (key === "client_no_context_takeover" || key === "server_no_context_takeover") {
              if (value !== true) {
                throw new TypeError(
                  `Invalid value for parameter "${key}": ${value}`
                );
              }
            } else {
              throw new Error(`Unknown parameter "${key}"`);
            }
            params[key] = value;
          });
        });
        return configurations;
      }
      /**
       * Decompress data. Concurrency limited.
       *
       * @param {Buffer} data Compressed data
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @public
       */
      decompress(data, fin, callback) {
        zlibLimiter.add((done) => {
          this._decompress(data, fin, (err, result) => {
            done();
            callback(err, result);
          });
        });
      }
      /**
       * Compress data. Concurrency limited.
       *
       * @param {(Buffer|String)} data Data to compress
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @public
       */
      compress(data, fin, callback) {
        zlibLimiter.add((done) => {
          this._compress(data, fin, (err, result) => {
            done();
            callback(err, result);
          });
        });
      }
      /**
       * Decompress data.
       *
       * @param {Buffer} data Compressed data
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @private
       */
      _decompress(data, fin, callback) {
        const endpoint = this._isServer ? "client" : "server";
        if (!this._inflate) {
          const key = `${endpoint}_max_window_bits`;
          const windowBits = typeof this.params[key] !== "number" ? zlib.Z_DEFAULT_WINDOWBITS : this.params[key];
          this._inflate = zlib.createInflateRaw({
            ...this._options.zlibInflateOptions,
            windowBits
          });
          this._inflate[kPerMessageDeflate] = this;
          this._inflate[kTotalLength] = 0;
          this._inflate[kBuffers] = [];
          this._inflate.on("error", inflateOnError);
          this._inflate.on("data", inflateOnData);
        }
        this._inflate[kCallback] = callback;
        this._inflate.write(data);
        if (fin) this._inflate.write(TRAILER);
        this._inflate.flush(() => {
          const err = this._inflate[kError];
          if (err) {
            this._inflate.close();
            this._inflate = null;
            callback(err);
            return;
          }
          const data2 = bufferUtil.concat(
            this._inflate[kBuffers],
            this._inflate[kTotalLength]
          );
          if (this._inflate._readableState.endEmitted) {
            this._inflate.close();
            this._inflate = null;
          } else {
            this._inflate[kTotalLength] = 0;
            this._inflate[kBuffers] = [];
            if (fin && this.params[`${endpoint}_no_context_takeover`]) {
              this._inflate.reset();
            }
          }
          callback(null, data2);
        });
      }
      /**
       * Compress data.
       *
       * @param {(Buffer|String)} data Data to compress
       * @param {Boolean} fin Specifies whether or not this is the last fragment
       * @param {Function} callback Callback
       * @private
       */
      _compress(data, fin, callback) {
        const endpoint = this._isServer ? "server" : "client";
        if (!this._deflate) {
          const key = `${endpoint}_max_window_bits`;
          const windowBits = typeof this.params[key] !== "number" ? zlib.Z_DEFAULT_WINDOWBITS : this.params[key];
          this._deflate = zlib.createDeflateRaw({
            ...this._options.zlibDeflateOptions,
            windowBits
          });
          this._deflate[kTotalLength] = 0;
          this._deflate[kBuffers] = [];
          this._deflate.on("data", deflateOnData);
        }
        this._deflate[kCallback] = callback;
        this._deflate.write(data);
        this._deflate.flush(zlib.Z_SYNC_FLUSH, () => {
          if (!this._deflate) {
            return;
          }
          let data2 = bufferUtil.concat(
            this._deflate[kBuffers],
            this._deflate[kTotalLength]
          );
          if (fin) {
            data2 = new FastBuffer(data2.buffer, data2.byteOffset, data2.length - 4);
          }
          this._deflate[kCallback] = null;
          this._deflate[kTotalLength] = 0;
          this._deflate[kBuffers] = [];
          if (fin && this.params[`${endpoint}_no_context_takeover`]) {
            this._deflate.reset();
          }
          callback(null, data2);
        });
      }
    };
    module.exports = PerMessageDeflate2;
    function deflateOnData(chunk) {
      this[kBuffers].push(chunk);
      this[kTotalLength] += chunk.length;
    }
    function inflateOnData(chunk) {
      this[kTotalLength] += chunk.length;
      if (this[kPerMessageDeflate]._maxPayload < 1 || this[kTotalLength] <= this[kPerMessageDeflate]._maxPayload) {
        this[kBuffers].push(chunk);
        return;
      }
      this[kError] = new RangeError("Max payload size exceeded");
      this[kError].code = "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH";
      this[kError][kStatusCode] = 1009;
      this.removeListener("data", inflateOnData);
      this.reset();
    }
    function inflateOnError(err) {
      this[kPerMessageDeflate]._inflate = null;
      if (this[kError]) {
        this[kCallback](this[kError]);
        return;
      }
      err[kStatusCode] = 1007;
      this[kCallback](err);
    }
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/validation.js
var require_validation = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/validation.js"(exports, module) {
    "use strict";
    var { isUtf8 } = __require("buffer");
    var { hasBlob } = require_constants();
    var tokenChars = [
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      // 0 - 15
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      // 16 - 31
      0,
      1,
      0,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      1,
      1,
      0,
      1,
      1,
      0,
      // 32 - 47
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      // 48 - 63
      0,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      // 64 - 79
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      1,
      1,
      // 80 - 95
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      // 96 - 111
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      1,
      0,
      1,
      0
      // 112 - 127
    ];
    function isValidStatusCode(code) {
      return code >= 1e3 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006 || code >= 3e3 && code <= 4999;
    }
    function _isValidUTF8(buf) {
      const len = buf.length;
      let i = 0;
      while (i < len) {
        if ((buf[i] & 128) === 0) {
          i++;
        } else if ((buf[i] & 224) === 192) {
          if (i + 1 === len || (buf[i + 1] & 192) !== 128 || (buf[i] & 254) === 192) {
            return false;
          }
          i += 2;
        } else if ((buf[i] & 240) === 224) {
          if (i + 2 >= len || (buf[i + 1] & 192) !== 128 || (buf[i + 2] & 192) !== 128 || buf[i] === 224 && (buf[i + 1] & 224) === 128 || // Overlong
          buf[i] === 237 && (buf[i + 1] & 224) === 160) {
            return false;
          }
          i += 3;
        } else if ((buf[i] & 248) === 240) {
          if (i + 3 >= len || (buf[i + 1] & 192) !== 128 || (buf[i + 2] & 192) !== 128 || (buf[i + 3] & 192) !== 128 || buf[i] === 240 && (buf[i + 1] & 240) === 128 || // Overlong
          buf[i] === 244 && buf[i + 1] > 143 || buf[i] > 244) {
            return false;
          }
          i += 4;
        } else {
          return false;
        }
      }
      return true;
    }
    function isBlob(value) {
      return hasBlob && typeof value === "object" && typeof value.arrayBuffer === "function" && typeof value.type === "string" && typeof value.stream === "function" && (value[Symbol.toStringTag] === "Blob" || value[Symbol.toStringTag] === "File");
    }
    module.exports = {
      isBlob,
      isValidStatusCode,
      isValidUTF8: _isValidUTF8,
      tokenChars
    };
    if (isUtf8) {
      module.exports.isValidUTF8 = function(buf) {
        return buf.length < 24 ? _isValidUTF8(buf) : isUtf8(buf);
      };
    } else if (!process.env.WS_NO_UTF_8_VALIDATE) {
      try {
        const isValidUTF8 = __require("utf-8-validate");
        module.exports.isValidUTF8 = function(buf) {
          return buf.length < 32 ? _isValidUTF8(buf) : isValidUTF8(buf);
        };
      } catch (e) {
      }
    }
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/receiver.js
var require_receiver = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/receiver.js"(exports, module) {
    "use strict";
    var { Writable } = __require("stream");
    var PerMessageDeflate2 = require_permessage_deflate();
    var {
      BINARY_TYPES,
      EMPTY_BUFFER,
      kStatusCode,
      kWebSocket
    } = require_constants();
    var { concat, toArrayBuffer, unmask } = require_buffer_util();
    var { isValidStatusCode, isValidUTF8 } = require_validation();
    var FastBuffer = Buffer[Symbol.species];
    var GET_INFO = 0;
    var GET_PAYLOAD_LENGTH_16 = 1;
    var GET_PAYLOAD_LENGTH_64 = 2;
    var GET_MASK = 3;
    var GET_DATA = 4;
    var INFLATING = 5;
    var DEFER_EVENT = 6;
    var Receiver2 = class extends Writable {
      /**
       * Creates a Receiver instance.
       *
       * @param {Object} [options] Options object
       * @param {Boolean} [options.allowSynchronousEvents=true] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {String} [options.binaryType=nodebuffer] The type for binary data
       * @param {Object} [options.extensions] An object containing the negotiated
       *     extensions
       * @param {Boolean} [options.isServer=false] Specifies whether to operate in
       *     client or server mode
       * @param {Number} [options.maxBufferedChunks=0] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=0] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=0] The maximum allowed message length
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       */
      constructor(options = {}) {
        super();
        this._allowSynchronousEvents = options.allowSynchronousEvents !== void 0 ? options.allowSynchronousEvents : true;
        this._binaryType = options.binaryType || BINARY_TYPES[0];
        this._extensions = options.extensions || {};
        this._isServer = !!options.isServer;
        this._maxBufferedChunks = options.maxBufferedChunks | 0;
        this._maxFragments = options.maxFragments | 0;
        this._maxPayload = options.maxPayload | 0;
        this._skipUTF8Validation = !!options.skipUTF8Validation;
        this[kWebSocket] = void 0;
        this._bufferedBytes = 0;
        this._buffers = [];
        this._compressed = false;
        this._payloadLength = 0;
        this._mask = void 0;
        this._fragmented = 0;
        this._masked = false;
        this._fin = false;
        this._opcode = 0;
        this._totalPayloadLength = 0;
        this._messageLength = 0;
        this._numFragments = 0;
        this._fragments = [];
        this._errored = false;
        this._loop = false;
        this._state = GET_INFO;
      }
      /**
       * Implements `Writable.prototype._write()`.
       *
       * @param {Buffer} chunk The chunk of data to write
       * @param {String} encoding The character encoding of `chunk`
       * @param {Function} cb Callback
       * @private
       */
      _write(chunk, encoding, cb) {
        if (this._opcode === 8 && this._state == GET_INFO) return cb();
        if (this._maxBufferedChunks > 0 && this._buffers.length >= this._maxBufferedChunks) {
          cb(
            this.createError(
              RangeError,
              "Too many buffered chunks",
              false,
              1008,
              "WS_ERR_TOO_MANY_BUFFERED_PARTS"
            )
          );
          return;
        }
        this._bufferedBytes += chunk.length;
        this._buffers.push(chunk);
        this.startLoop(cb);
      }
      /**
       * Consumes `n` bytes from the buffered data.
       *
       * @param {Number} n The number of bytes to consume
       * @return {Buffer} The consumed bytes
       * @private
       */
      consume(n) {
        this._bufferedBytes -= n;
        if (n === this._buffers[0].length) return this._buffers.shift();
        if (n < this._buffers[0].length) {
          const buf = this._buffers[0];
          this._buffers[0] = new FastBuffer(
            buf.buffer,
            buf.byteOffset + n,
            buf.length - n
          );
          return new FastBuffer(buf.buffer, buf.byteOffset, n);
        }
        const dst = Buffer.allocUnsafe(n);
        do {
          const buf = this._buffers[0];
          const offset = dst.length - n;
          if (n >= buf.length) {
            dst.set(this._buffers.shift(), offset);
          } else {
            dst.set(new Uint8Array(buf.buffer, buf.byteOffset, n), offset);
            this._buffers[0] = new FastBuffer(
              buf.buffer,
              buf.byteOffset + n,
              buf.length - n
            );
          }
          n -= buf.length;
        } while (n > 0);
        return dst;
      }
      /**
       * Starts the parsing loop.
       *
       * @param {Function} cb Callback
       * @private
       */
      startLoop(cb) {
        this._loop = true;
        do {
          switch (this._state) {
            case GET_INFO:
              this.getInfo(cb);
              break;
            case GET_PAYLOAD_LENGTH_16:
              this.getPayloadLength16(cb);
              break;
            case GET_PAYLOAD_LENGTH_64:
              this.getPayloadLength64(cb);
              break;
            case GET_MASK:
              this.getMask();
              break;
            case GET_DATA:
              this.getData(cb);
              break;
            case INFLATING:
            case DEFER_EVENT:
              this._loop = false;
              return;
          }
        } while (this._loop);
        if (!this._errored) cb();
      }
      /**
       * Reads the first two bytes of a frame.
       *
       * @param {Function} cb Callback
       * @private
       */
      getInfo(cb) {
        if (this._bufferedBytes < 2) {
          this._loop = false;
          return;
        }
        let buf = this._buffers[0];
        if (buf.length > 2) {
          this._bufferedBytes -= 2;
          this._buffers[0] = new FastBuffer(
            buf.buffer,
            buf.byteOffset + 2,
            buf.length - 2
          );
        } else {
          buf = this.consume(2);
        }
        if ((buf[0] & 48) !== 0) {
          const error = this.createError(
            RangeError,
            "RSV2 and RSV3 must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_RSV_2_3"
          );
          cb(error);
          return;
        }
        const compressed = (buf[0] & 64) === 64;
        if (compressed && !this._extensions[PerMessageDeflate2.extensionName]) {
          const error = this.createError(
            RangeError,
            "RSV1 must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_RSV_1"
          );
          cb(error);
          return;
        }
        this._fin = (buf[0] & 128) === 128;
        this._opcode = buf[0] & 15;
        this._payloadLength = buf[1] & 127;
        if (this._opcode === 0) {
          if (compressed) {
            const error = this.createError(
              RangeError,
              "RSV1 must be clear",
              true,
              1002,
              "WS_ERR_UNEXPECTED_RSV_1"
            );
            cb(error);
            return;
          }
          if (!this._fragmented) {
            const error = this.createError(
              RangeError,
              "invalid opcode 0",
              true,
              1002,
              "WS_ERR_INVALID_OPCODE"
            );
            cb(error);
            return;
          }
          this._opcode = this._fragmented;
        } else if (this._opcode === 1 || this._opcode === 2) {
          if (this._fragmented) {
            const error = this.createError(
              RangeError,
              `invalid opcode ${this._opcode}`,
              true,
              1002,
              "WS_ERR_INVALID_OPCODE"
            );
            cb(error);
            return;
          }
          this._compressed = compressed;
        } else if (this._opcode > 7 && this._opcode < 11) {
          if (!this._fin) {
            const error = this.createError(
              RangeError,
              "FIN must be set",
              true,
              1002,
              "WS_ERR_EXPECTED_FIN"
            );
            cb(error);
            return;
          }
          if (compressed) {
            const error = this.createError(
              RangeError,
              "RSV1 must be clear",
              true,
              1002,
              "WS_ERR_UNEXPECTED_RSV_1"
            );
            cb(error);
            return;
          }
          if (this._payloadLength > 125 || this._opcode === 8 && this._payloadLength === 1) {
            const error = this.createError(
              RangeError,
              `invalid payload length ${this._payloadLength}`,
              true,
              1002,
              "WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH"
            );
            cb(error);
            return;
          }
        } else {
          const error = this.createError(
            RangeError,
            `invalid opcode ${this._opcode}`,
            true,
            1002,
            "WS_ERR_INVALID_OPCODE"
          );
          cb(error);
          return;
        }
        if (!this._fin && !this._fragmented) this._fragmented = this._opcode;
        this._masked = (buf[1] & 128) === 128;
        if (this._isServer) {
          if (!this._masked) {
            const error = this.createError(
              RangeError,
              "MASK must be set",
              true,
              1002,
              "WS_ERR_EXPECTED_MASK"
            );
            cb(error);
            return;
          }
        } else if (this._masked) {
          const error = this.createError(
            RangeError,
            "MASK must be clear",
            true,
            1002,
            "WS_ERR_UNEXPECTED_MASK"
          );
          cb(error);
          return;
        }
        if (this._payloadLength === 126) this._state = GET_PAYLOAD_LENGTH_16;
        else if (this._payloadLength === 127) this._state = GET_PAYLOAD_LENGTH_64;
        else this.haveLength(cb);
      }
      /**
       * Gets extended payload length (7+16).
       *
       * @param {Function} cb Callback
       * @private
       */
      getPayloadLength16(cb) {
        if (this._bufferedBytes < 2) {
          this._loop = false;
          return;
        }
        this._payloadLength = this.consume(2).readUInt16BE(0);
        this.haveLength(cb);
      }
      /**
       * Gets extended payload length (7+64).
       *
       * @param {Function} cb Callback
       * @private
       */
      getPayloadLength64(cb) {
        if (this._bufferedBytes < 8) {
          this._loop = false;
          return;
        }
        const buf = this.consume(8);
        const num = buf.readUInt32BE(0);
        if (num > Math.pow(2, 53 - 32) - 1) {
          const error = this.createError(
            RangeError,
            "Unsupported WebSocket frame: payload length > 2^53 - 1",
            false,
            1009,
            "WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH"
          );
          cb(error);
          return;
        }
        this._payloadLength = num * Math.pow(2, 32) + buf.readUInt32BE(4);
        this.haveLength(cb);
      }
      /**
       * Payload length has been read.
       *
       * @param {Function} cb Callback
       * @private
       */
      haveLength(cb) {
        if (this._payloadLength && this._opcode < 8) {
          this._totalPayloadLength += this._payloadLength;
          if (this._totalPayloadLength > this._maxPayload && this._maxPayload > 0) {
            const error = this.createError(
              RangeError,
              "Max payload size exceeded",
              false,
              1009,
              "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
            );
            cb(error);
            return;
          }
        }
        if (this._masked) this._state = GET_MASK;
        else this._state = GET_DATA;
      }
      /**
       * Reads mask bytes.
       *
       * @private
       */
      getMask() {
        if (this._bufferedBytes < 4) {
          this._loop = false;
          return;
        }
        this._mask = this.consume(4);
        this._state = GET_DATA;
      }
      /**
       * Reads data bytes.
       *
       * @param {Function} cb Callback
       * @private
       */
      getData(cb) {
        let data = EMPTY_BUFFER;
        if (this._payloadLength) {
          if (this._bufferedBytes < this._payloadLength) {
            this._loop = false;
            return;
          }
          data = this.consume(this._payloadLength);
          if (this._masked && (this._mask[0] | this._mask[1] | this._mask[2] | this._mask[3]) !== 0) {
            unmask(data, this._mask);
          }
        }
        this._mask = void 0;
        if (this._opcode > 7) {
          this.controlMessage(data, cb);
          return;
        }
        if (this._maxFragments > 0 && ++this._numFragments > this._maxFragments) {
          const error = this.createError(
            RangeError,
            "Too many message fragments",
            false,
            1008,
            "WS_ERR_TOO_MANY_BUFFERED_PARTS"
          );
          cb(error);
          return;
        }
        if (this._compressed) {
          this._state = INFLATING;
          this.decompress(data, cb);
          return;
        }
        if (data.length) {
          this._messageLength = this._totalPayloadLength;
          this._fragments.push(data);
        }
        this.dataMessage(cb);
      }
      /**
       * Decompresses data.
       *
       * @param {Buffer} data Compressed data
       * @param {Function} cb Callback
       * @private
       */
      decompress(data, cb) {
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        perMessageDeflate.decompress(data, this._fin, (err, buf) => {
          if (err) return cb(err);
          if (buf.length) {
            this._messageLength += buf.length;
            if (this._messageLength > this._maxPayload && this._maxPayload > 0) {
              const error = this.createError(
                RangeError,
                "Max payload size exceeded",
                false,
                1009,
                "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
              );
              cb(error);
              return;
            }
            this._fragments.push(buf);
          }
          this.dataMessage(cb);
          if (this._state === GET_INFO) this.startLoop(cb);
        });
      }
      /**
       * Handles a data message.
       *
       * @param {Function} cb Callback
       * @private
       */
      dataMessage(cb) {
        if (!this._fin) {
          this._state = GET_INFO;
          return;
        }
        const messageLength = this._messageLength;
        const fragments = this._fragments;
        this._totalPayloadLength = 0;
        this._messageLength = 0;
        this._fragmented = 0;
        this._numFragments = 0;
        this._fragments = [];
        if (this._opcode === 2) {
          let data;
          if (this._binaryType === "nodebuffer") {
            data = concat(fragments, messageLength);
          } else if (this._binaryType === "arraybuffer") {
            data = toArrayBuffer(concat(fragments, messageLength));
          } else if (this._binaryType === "blob") {
            data = new Blob(fragments);
          } else {
            data = fragments;
          }
          if (this._allowSynchronousEvents) {
            this.emit("message", data, true);
            this._state = GET_INFO;
          } else {
            this._state = DEFER_EVENT;
            setImmediate(() => {
              this.emit("message", data, true);
              this._state = GET_INFO;
              this.startLoop(cb);
            });
          }
        } else {
          const buf = concat(fragments, messageLength);
          if (!this._skipUTF8Validation && !isValidUTF8(buf)) {
            const error = this.createError(
              Error,
              "invalid UTF-8 sequence",
              true,
              1007,
              "WS_ERR_INVALID_UTF8"
            );
            cb(error);
            return;
          }
          if (this._state === INFLATING || this._allowSynchronousEvents) {
            this.emit("message", buf, false);
            this._state = GET_INFO;
          } else {
            this._state = DEFER_EVENT;
            setImmediate(() => {
              this.emit("message", buf, false);
              this._state = GET_INFO;
              this.startLoop(cb);
            });
          }
        }
      }
      /**
       * Handles a control message.
       *
       * @param {Buffer} data Data to handle
       * @return {(Error|RangeError|undefined)} A possible error
       * @private
       */
      controlMessage(data, cb) {
        if (this._opcode === 8) {
          if (data.length === 0) {
            this._loop = false;
            this.emit("conclude", 1005, EMPTY_BUFFER);
            this.end();
          } else {
            const code = data.readUInt16BE(0);
            if (!isValidStatusCode(code)) {
              const error = this.createError(
                RangeError,
                `invalid status code ${code}`,
                true,
                1002,
                "WS_ERR_INVALID_CLOSE_CODE"
              );
              cb(error);
              return;
            }
            const buf = new FastBuffer(
              data.buffer,
              data.byteOffset + 2,
              data.length - 2
            );
            if (!this._skipUTF8Validation && !isValidUTF8(buf)) {
              const error = this.createError(
                Error,
                "invalid UTF-8 sequence",
                true,
                1007,
                "WS_ERR_INVALID_UTF8"
              );
              cb(error);
              return;
            }
            this._loop = false;
            this.emit("conclude", code, buf);
            this.end();
          }
          this._state = GET_INFO;
          return;
        }
        if (this._allowSynchronousEvents) {
          this.emit(this._opcode === 9 ? "ping" : "pong", data);
          this._state = GET_INFO;
        } else {
          this._state = DEFER_EVENT;
          setImmediate(() => {
            this.emit(this._opcode === 9 ? "ping" : "pong", data);
            this._state = GET_INFO;
            this.startLoop(cb);
          });
        }
      }
      /**
       * Builds an error object.
       *
       * @param {function(new:Error|RangeError)} ErrorCtor The error constructor
       * @param {String} message The error message
       * @param {Boolean} prefix Specifies whether or not to add a default prefix to
       *     `message`
       * @param {Number} statusCode The status code
       * @param {String} errorCode The exposed error code
       * @return {(Error|RangeError)} The error
       * @private
       */
      createError(ErrorCtor, message, prefix, statusCode, errorCode) {
        this._loop = false;
        this._errored = true;
        const err = new ErrorCtor(
          prefix ? `Invalid WebSocket frame: ${message}` : message
        );
        Error.captureStackTrace(err, this.createError);
        err.code = errorCode;
        err[kStatusCode] = statusCode;
        return err;
      }
    };
    module.exports = Receiver2;
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/sender.js
var require_sender = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/sender.js"(exports, module) {
    "use strict";
    var { Duplex } = __require("stream");
    var { randomFillSync } = __require("crypto");
    var {
      types: { isUint8Array }
    } = __require("util");
    var PerMessageDeflate2 = require_permessage_deflate();
    var { EMPTY_BUFFER, kWebSocket, NOOP } = require_constants();
    var { isBlob, isValidStatusCode } = require_validation();
    var { mask: applyMask, toBuffer } = require_buffer_util();
    var kByteLength = Symbol("kByteLength");
    var maskBuffer = Buffer.alloc(4);
    var RANDOM_POOL_SIZE = 8 * 1024;
    var randomPool;
    var randomPoolPointer = RANDOM_POOL_SIZE;
    var DEFAULT = 0;
    var DEFLATING = 1;
    var GET_BLOB_DATA = 2;
    var Sender2 = class _Sender {
      /**
       * Creates a Sender instance.
       *
       * @param {Duplex} socket The connection socket
       * @param {Object} [extensions] An object containing the negotiated extensions
       * @param {Function} [generateMask] The function used to generate the masking
       *     key
       */
      constructor(socket, extensions, generateMask) {
        this._extensions = extensions || {};
        if (generateMask) {
          this._generateMask = generateMask;
          this._maskBuffer = Buffer.alloc(4);
        }
        this._socket = socket;
        this._firstFragment = true;
        this._compress = false;
        this._bufferedBytes = 0;
        this._queue = [];
        this._state = DEFAULT;
        this.onerror = NOOP;
        this[kWebSocket] = void 0;
      }
      /**
       * Frames a piece of data according to the HyBi WebSocket protocol.
       *
       * @param {(Buffer|String)} data The data to frame
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @return {(Buffer|String)[]} The framed data
       * @public
       */
      static frame(data, options) {
        let mask;
        let merge = false;
        let offset = 2;
        let skipMasking = false;
        if (options.mask) {
          mask = options.maskBuffer || maskBuffer;
          if (options.generateMask) {
            options.generateMask(mask);
          } else {
            if (randomPoolPointer === RANDOM_POOL_SIZE) {
              if (randomPool === void 0) {
                randomPool = Buffer.alloc(RANDOM_POOL_SIZE);
              }
              randomFillSync(randomPool, 0, RANDOM_POOL_SIZE);
              randomPoolPointer = 0;
            }
            mask[0] = randomPool[randomPoolPointer++];
            mask[1] = randomPool[randomPoolPointer++];
            mask[2] = randomPool[randomPoolPointer++];
            mask[3] = randomPool[randomPoolPointer++];
          }
          skipMasking = (mask[0] | mask[1] | mask[2] | mask[3]) === 0;
          offset = 6;
        }
        let dataLength;
        if (typeof data === "string") {
          if ((!options.mask || skipMasking) && options[kByteLength] !== void 0) {
            dataLength = options[kByteLength];
          } else {
            data = Buffer.from(data);
            dataLength = data.length;
          }
        } else {
          dataLength = data.length;
          merge = options.mask && options.readOnly && !skipMasking;
        }
        let payloadLength = dataLength;
        if (dataLength >= 65536) {
          offset += 8;
          payloadLength = 127;
        } else if (dataLength > 125) {
          offset += 2;
          payloadLength = 126;
        }
        const target = Buffer.allocUnsafe(merge ? dataLength + offset : offset);
        target[0] = options.fin ? options.opcode | 128 : options.opcode;
        if (options.rsv1) target[0] |= 64;
        target[1] = payloadLength;
        if (payloadLength === 126) {
          target.writeUInt16BE(dataLength, 2);
        } else if (payloadLength === 127) {
          target[2] = target[3] = 0;
          target.writeUIntBE(dataLength, 4, 6);
        }
        if (!options.mask) {
          return dataLength ? [target, data] : [target];
        }
        target[1] |= 128;
        target[offset - 4] = mask[0];
        target[offset - 3] = mask[1];
        target[offset - 2] = mask[2];
        target[offset - 1] = mask[3];
        if (!dataLength) return [target];
        if (skipMasking) return [target, data];
        if (merge) {
          applyMask(data, mask, target, offset, dataLength);
          return [target];
        }
        applyMask(data, mask, data, 0, dataLength);
        return [target, data];
      }
      /**
       * Sends a close message to the other peer.
       *
       * @param {Number} [code] The status code component of the body
       * @param {(String|Buffer)} [data] The message component of the body
       * @param {Boolean} [mask=false] Specifies whether or not to mask the message
       * @param {Function} [cb] Callback
       * @public
       */
      close(code, data, mask, cb) {
        let buf;
        if (code === void 0) {
          buf = EMPTY_BUFFER;
        } else if (typeof code !== "number" || !isValidStatusCode(code)) {
          throw new TypeError("First argument must be a valid error code number");
        } else if (data === void 0 || !data.length) {
          buf = Buffer.allocUnsafe(2);
          buf.writeUInt16BE(code, 0);
        } else {
          const length = Buffer.byteLength(data);
          if (length > 123) {
            throw new RangeError("The message must not be greater than 123 bytes");
          }
          buf = Buffer.allocUnsafe(2 + length);
          buf.writeUInt16BE(code, 0);
          if (typeof data === "string") {
            buf.write(data, 2);
          } else if (isUint8Array(data)) {
            buf.set(data, 2);
          } else {
            throw new TypeError("Second argument must be a string or a Uint8Array");
          }
        }
        const options = {
          [kByteLength]: buf.length,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 8,
          readOnly: false,
          rsv1: false
        };
        if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, buf, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(buf, options), cb);
        }
      }
      /**
       * Sends a ping message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Boolean} [mask=false] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback
       * @public
       */
      ping(data, mask, cb) {
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (byteLength > 125) {
          throw new RangeError("The data size must not be greater than 125 bytes");
        }
        const options = {
          [kByteLength]: byteLength,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 9,
          readOnly,
          rsv1: false
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, false, options, cb]);
          } else {
            this.getBlobData(data, false, options, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(data, options), cb);
        }
      }
      /**
       * Sends a pong message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Boolean} [mask=false] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback
       * @public
       */
      pong(data, mask, cb) {
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (byteLength > 125) {
          throw new RangeError("The data size must not be greater than 125 bytes");
        }
        const options = {
          [kByteLength]: byteLength,
          fin: true,
          generateMask: this._generateMask,
          mask,
          maskBuffer: this._maskBuffer,
          opcode: 10,
          readOnly,
          rsv1: false
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, false, options, cb]);
          } else {
            this.getBlobData(data, false, options, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, false, options, cb]);
        } else {
          this.sendFrame(_Sender.frame(data, options), cb);
        }
      }
      /**
       * Sends a data message to the other peer.
       *
       * @param {*} data The message to send
       * @param {Object} options Options object
       * @param {Boolean} [options.binary=false] Specifies whether `data` is binary
       *     or text
       * @param {Boolean} [options.compress=false] Specifies whether or not to
       *     compress `data`
       * @param {Boolean} [options.fin=false] Specifies whether the fragment is the
       *     last one
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Function} [cb] Callback
       * @public
       */
      send(data, options, cb) {
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        let opcode = options.binary ? 2 : 1;
        let rsv1 = options.compress;
        let byteLength;
        let readOnly;
        if (typeof data === "string") {
          byteLength = Buffer.byteLength(data);
          readOnly = false;
        } else if (isBlob(data)) {
          byteLength = data.size;
          readOnly = false;
        } else {
          data = toBuffer(data);
          byteLength = data.length;
          readOnly = toBuffer.readOnly;
        }
        if (this._firstFragment) {
          this._firstFragment = false;
          if (rsv1 && perMessageDeflate && perMessageDeflate.params[perMessageDeflate._isServer ? "server_no_context_takeover" : "client_no_context_takeover"]) {
            rsv1 = byteLength >= perMessageDeflate._threshold;
          }
          this._compress = rsv1;
        } else {
          rsv1 = false;
          opcode = 0;
        }
        if (options.fin) this._firstFragment = true;
        const opts = {
          [kByteLength]: byteLength,
          fin: options.fin,
          generateMask: this._generateMask,
          mask: options.mask,
          maskBuffer: this._maskBuffer,
          opcode,
          readOnly,
          rsv1
        };
        if (isBlob(data)) {
          if (this._state !== DEFAULT) {
            this.enqueue([this.getBlobData, data, this._compress, opts, cb]);
          } else {
            this.getBlobData(data, this._compress, opts, cb);
          }
        } else if (this._state !== DEFAULT) {
          this.enqueue([this.dispatch, data, this._compress, opts, cb]);
        } else {
          this.dispatch(data, this._compress, opts, cb);
        }
      }
      /**
       * Gets the contents of a blob as binary data.
       *
       * @param {Blob} blob The blob
       * @param {Boolean} [compress=false] Specifies whether or not to compress
       *     the data
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @param {Function} [cb] Callback
       * @private
       */
      getBlobData(blob, compress, options, cb) {
        this._bufferedBytes += options[kByteLength];
        this._state = GET_BLOB_DATA;
        blob.arrayBuffer().then((arrayBuffer) => {
          if (this._socket.destroyed) {
            const err = new Error(
              "The socket was closed while the blob was being read"
            );
            process.nextTick(callCallbacks, this, err, cb);
            return;
          }
          this._bufferedBytes -= options[kByteLength];
          const data = toBuffer(arrayBuffer);
          if (!compress) {
            this._state = DEFAULT;
            this.sendFrame(_Sender.frame(data, options), cb);
            this.dequeue();
          } else {
            this.dispatch(data, compress, options, cb);
          }
        }).catch((err) => {
          process.nextTick(onError, this, err, cb);
        });
      }
      /**
       * Dispatches a message.
       *
       * @param {(Buffer|String)} data The message to send
       * @param {Boolean} [compress=false] Specifies whether or not to compress
       *     `data`
       * @param {Object} options Options object
       * @param {Boolean} [options.fin=false] Specifies whether or not to set the
       *     FIN bit
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Boolean} [options.mask=false] Specifies whether or not to mask
       *     `data`
       * @param {Buffer} [options.maskBuffer] The buffer used to store the masking
       *     key
       * @param {Number} options.opcode The opcode
       * @param {Boolean} [options.readOnly=false] Specifies whether `data` can be
       *     modified
       * @param {Boolean} [options.rsv1=false] Specifies whether or not to set the
       *     RSV1 bit
       * @param {Function} [cb] Callback
       * @private
       */
      dispatch(data, compress, options, cb) {
        if (!compress) {
          this.sendFrame(_Sender.frame(data, options), cb);
          return;
        }
        const perMessageDeflate = this._extensions[PerMessageDeflate2.extensionName];
        this._bufferedBytes += options[kByteLength];
        this._state = DEFLATING;
        perMessageDeflate.compress(data, options.fin, (_, buf) => {
          if (this._socket.destroyed) {
            const err = new Error(
              "The socket was closed while data was being compressed"
            );
            callCallbacks(this, err, cb);
            return;
          }
          this._bufferedBytes -= options[kByteLength];
          this._state = DEFAULT;
          options.readOnly = false;
          this.sendFrame(_Sender.frame(buf, options), cb);
          this.dequeue();
        });
      }
      /**
       * Executes queued send operations.
       *
       * @private
       */
      dequeue() {
        while (this._state === DEFAULT && this._queue.length) {
          const params = this._queue.shift();
          this._bufferedBytes -= params[3][kByteLength];
          Reflect.apply(params[0], this, params.slice(1));
        }
      }
      /**
       * Enqueues a send operation.
       *
       * @param {Array} params Send operation parameters.
       * @private
       */
      enqueue(params) {
        this._bufferedBytes += params[3][kByteLength];
        this._queue.push(params);
      }
      /**
       * Sends a frame.
       *
       * @param {(Buffer | String)[]} list The frame to send
       * @param {Function} [cb] Callback
       * @private
       */
      sendFrame(list, cb) {
        if (list.length === 2) {
          this._socket.cork();
          this._socket.write(list[0]);
          this._socket.write(list[1], cb);
          this._socket.uncork();
        } else {
          this._socket.write(list[0], cb);
        }
      }
    };
    module.exports = Sender2;
    function callCallbacks(sender, err, cb) {
      if (typeof cb === "function") cb(err);
      for (let i = 0; i < sender._queue.length; i++) {
        const params = sender._queue[i];
        const callback = params[params.length - 1];
        if (typeof callback === "function") callback(err);
      }
    }
    function onError(sender, err, cb) {
      callCallbacks(sender, err, cb);
      sender.onerror(err);
    }
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/event-target.js
var require_event_target = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/event-target.js"(exports, module) {
    "use strict";
    var { kForOnEventAttribute, kListener } = require_constants();
    var kCode = Symbol("kCode");
    var kData = Symbol("kData");
    var kError = Symbol("kError");
    var kMessage = Symbol("kMessage");
    var kReason = Symbol("kReason");
    var kTarget = Symbol("kTarget");
    var kType = Symbol("kType");
    var kWasClean = Symbol("kWasClean");
    var Event = class {
      /**
       * Create a new `Event`.
       *
       * @param {String} type The name of the event
       * @throws {TypeError} If the `type` argument is not specified
       */
      constructor(type) {
        this[kTarget] = null;
        this[kType] = type;
      }
      /**
       * @type {*}
       */
      get target() {
        return this[kTarget];
      }
      /**
       * @type {String}
       */
      get type() {
        return this[kType];
      }
    };
    Object.defineProperty(Event.prototype, "target", { enumerable: true });
    Object.defineProperty(Event.prototype, "type", { enumerable: true });
    var CloseEvent = class extends Event {
      /**
       * Create a new `CloseEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {Number} [options.code=0] The status code explaining why the
       *     connection was closed
       * @param {String} [options.reason=''] A human-readable string explaining why
       *     the connection was closed
       * @param {Boolean} [options.wasClean=false] Indicates whether or not the
       *     connection was cleanly closed
       */
      constructor(type, options = {}) {
        super(type);
        this[kCode] = options.code === void 0 ? 0 : options.code;
        this[kReason] = options.reason === void 0 ? "" : options.reason;
        this[kWasClean] = options.wasClean === void 0 ? false : options.wasClean;
      }
      /**
       * @type {Number}
       */
      get code() {
        return this[kCode];
      }
      /**
       * @type {String}
       */
      get reason() {
        return this[kReason];
      }
      /**
       * @type {Boolean}
       */
      get wasClean() {
        return this[kWasClean];
      }
    };
    Object.defineProperty(CloseEvent.prototype, "code", { enumerable: true });
    Object.defineProperty(CloseEvent.prototype, "reason", { enumerable: true });
    Object.defineProperty(CloseEvent.prototype, "wasClean", { enumerable: true });
    var ErrorEvent = class extends Event {
      /**
       * Create a new `ErrorEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {*} [options.error=null] The error that generated this event
       * @param {String} [options.message=''] The error message
       */
      constructor(type, options = {}) {
        super(type);
        this[kError] = options.error === void 0 ? null : options.error;
        this[kMessage] = options.message === void 0 ? "" : options.message;
      }
      /**
       * @type {*}
       */
      get error() {
        return this[kError];
      }
      /**
       * @type {String}
       */
      get message() {
        return this[kMessage];
      }
    };
    Object.defineProperty(ErrorEvent.prototype, "error", { enumerable: true });
    Object.defineProperty(ErrorEvent.prototype, "message", { enumerable: true });
    var MessageEvent = class extends Event {
      /**
       * Create a new `MessageEvent`.
       *
       * @param {String} type The name of the event
       * @param {Object} [options] A dictionary object that allows for setting
       *     attributes via object members of the same name
       * @param {*} [options.data=null] The message content
       */
      constructor(type, options = {}) {
        super(type);
        this[kData] = options.data === void 0 ? null : options.data;
      }
      /**
       * @type {*}
       */
      get data() {
        return this[kData];
      }
    };
    Object.defineProperty(MessageEvent.prototype, "data", { enumerable: true });
    var EventTarget = {
      /**
       * Register an event listener.
       *
       * @param {String} type A string representing the event type to listen for
       * @param {(Function|Object)} handler The listener to add
       * @param {Object} [options] An options object specifies characteristics about
       *     the event listener
       * @param {Boolean} [options.once=false] A `Boolean` indicating that the
       *     listener should be invoked at most once after being added. If `true`,
       *     the listener would be automatically removed when invoked.
       * @public
       */
      addEventListener(type, handler, options = {}) {
        for (const listener of this.listeners(type)) {
          if (!options[kForOnEventAttribute] && listener[kListener] === handler && !listener[kForOnEventAttribute]) {
            return;
          }
        }
        let wrapper;
        if (type === "message") {
          wrapper = function onMessage(data, isBinary) {
            const event = new MessageEvent("message", {
              data: isBinary ? data : data.toString()
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "close") {
          wrapper = function onClose(code, message) {
            const event = new CloseEvent("close", {
              code,
              reason: message.toString(),
              wasClean: this._closeFrameReceived && this._closeFrameSent
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "error") {
          wrapper = function onError(error) {
            const event = new ErrorEvent("error", {
              error,
              message: error.message
            });
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else if (type === "open") {
          wrapper = function onOpen() {
            const event = new Event("open");
            event[kTarget] = this;
            callListener(handler, this, event);
          };
        } else {
          return;
        }
        wrapper[kForOnEventAttribute] = !!options[kForOnEventAttribute];
        wrapper[kListener] = handler;
        if (options.once) {
          this.once(type, wrapper);
        } else {
          this.on(type, wrapper);
        }
      },
      /**
       * Remove an event listener.
       *
       * @param {String} type A string representing the event type to remove
       * @param {(Function|Object)} handler The listener to remove
       * @public
       */
      removeEventListener(type, handler) {
        for (const listener of this.listeners(type)) {
          if (listener[kListener] === handler && !listener[kForOnEventAttribute]) {
            this.removeListener(type, listener);
            break;
          }
        }
      }
    };
    module.exports = {
      CloseEvent,
      ErrorEvent,
      Event,
      EventTarget,
      MessageEvent
    };
    function callListener(listener, thisArg, event) {
      if (typeof listener === "object" && listener.handleEvent) {
        listener.handleEvent.call(listener, event);
      } else {
        listener.call(thisArg, event);
      }
    }
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/extension.js
var require_extension = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/extension.js"(exports, module) {
    "use strict";
    var { tokenChars } = require_validation();
    function push(dest, name2, elem) {
      if (dest[name2] === void 0) dest[name2] = [elem];
      else dest[name2].push(elem);
    }
    function parse2(header) {
      const offers = /* @__PURE__ */ Object.create(null);
      let params = /* @__PURE__ */ Object.create(null);
      let mustUnescape = false;
      let isEscaping = false;
      let inQuotes = false;
      let extensionName;
      let paramName;
      let start = -1;
      let code = -1;
      let end = -1;
      let i = 0;
      for (; i < header.length; i++) {
        code = header.charCodeAt(i);
        if (extensionName === void 0) {
          if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (i !== 0 && (code === 32 || code === 9)) {
            if (end === -1 && start !== -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            const name2 = header.slice(start, end);
            if (code === 44) {
              push(offers, name2, params);
              params = /* @__PURE__ */ Object.create(null);
            } else {
              extensionName = name2;
            }
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        } else if (paramName === void 0) {
          if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (code === 32 || code === 9) {
            if (end === -1 && start !== -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            push(params, header.slice(start, end), true);
            if (code === 44) {
              push(offers, extensionName, params);
              params = /* @__PURE__ */ Object.create(null);
              extensionName = void 0;
            }
            start = end = -1;
          } else if (code === 61 && start !== -1 && end === -1) {
            paramName = header.slice(start, i);
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        } else {
          if (isEscaping) {
            if (tokenChars[code] !== 1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (start === -1) start = i;
            else if (!mustUnescape) mustUnescape = true;
            isEscaping = false;
          } else if (inQuotes) {
            if (tokenChars[code] === 1) {
              if (start === -1) start = i;
            } else if (code === 34 && start !== -1) {
              inQuotes = false;
              end = i;
            } else if (code === 92) {
              isEscaping = true;
            } else {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
          } else if (code === 34 && header.charCodeAt(i - 1) === 61) {
            inQuotes = true;
          } else if (end === -1 && tokenChars[code] === 1) {
            if (start === -1) start = i;
          } else if (start !== -1 && (code === 32 || code === 9)) {
            if (end === -1) end = i;
          } else if (code === 59 || code === 44) {
            if (start === -1) {
              throw new SyntaxError(`Unexpected character at index ${i}`);
            }
            if (end === -1) end = i;
            let value = header.slice(start, end);
            if (mustUnescape) {
              value = value.replace(/\\/g, "");
              mustUnescape = false;
            }
            push(params, paramName, value);
            if (code === 44) {
              push(offers, extensionName, params);
              params = /* @__PURE__ */ Object.create(null);
              extensionName = void 0;
            }
            paramName = void 0;
            start = end = -1;
          } else {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
        }
      }
      if (start === -1 || inQuotes || code === 32 || code === 9) {
        throw new SyntaxError("Unexpected end of input");
      }
      if (end === -1) end = i;
      const token = header.slice(start, end);
      if (extensionName === void 0) {
        push(offers, token, params);
      } else {
        if (paramName === void 0) {
          push(params, token, true);
        } else if (mustUnescape) {
          push(params, paramName, token.replace(/\\/g, ""));
        } else {
          push(params, paramName, token);
        }
        push(offers, extensionName, params);
      }
      return offers;
    }
    function format(extensions) {
      return Object.keys(extensions).map((extension2) => {
        let configurations = extensions[extension2];
        if (!Array.isArray(configurations)) configurations = [configurations];
        return configurations.map((params) => {
          return [extension2].concat(
            Object.keys(params).map((k) => {
              let values = params[k];
              if (!Array.isArray(values)) values = [values];
              return values.map((v) => v === true ? k : `${k}=${v}`).join("; ");
            })
          ).join("; ");
        }).join(", ");
      }).join(", ");
    }
    module.exports = { format, parse: parse2 };
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/websocket.js
var require_websocket = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/websocket.js"(exports, module) {
    "use strict";
    var EventEmitter = __require("events");
    var https = __require("https");
    var http = __require("http");
    var net = __require("net");
    var querystring = __require("querystring");
    var tls = __require("tls");
    var { randomBytes: randomBytes3, createHash: createHash2 } = __require("crypto");
    var { Duplex, Readable } = __require("stream");
    var { URL: URL2 } = __require("url");
    var PerMessageDeflate2 = require_permessage_deflate();
    var Receiver2 = require_receiver();
    var Sender2 = require_sender();
    var { isBlob } = require_validation();
    var {
      BINARY_TYPES,
      CLOSE_TIMEOUT,
      EMPTY_BUFFER,
      GUID,
      kForOnEventAttribute,
      kListener,
      kStatusCode,
      kWebSocket,
      NOOP
    } = require_constants();
    var {
      EventTarget: { addEventListener, removeEventListener }
    } = require_event_target();
    var { format, parse: parse2 } = require_extension();
    var { toBuffer } = require_buffer_util();
    var kAborted = Symbol("kAborted");
    var protocolVersions = [8, 13];
    var readyStates = ["CONNECTING", "OPEN", "CLOSING", "CLOSED"];
    var subprotocolRegex = /^[!#$%&'*+\-.0-9A-Z^_`|a-z~]+$/;
    var WebSocket2 = class _WebSocket extends EventEmitter {
      /**
       * Create a new `WebSocket`.
       *
       * @param {(String|URL)} address The URL to which to connect
       * @param {(String|String[])} [protocols] The subprotocols
       * @param {Object} [options] Connection options
       */
      constructor(address, protocols, options) {
        super();
        this._binaryType = BINARY_TYPES[0];
        this._closeCode = 1006;
        this._closeFrameReceived = false;
        this._closeFrameSent = false;
        this._closeMessage = EMPTY_BUFFER;
        this._closeTimer = null;
        this._errorEmitted = false;
        this._extensions = {};
        this._paused = false;
        this._protocol = "";
        this._readyState = _WebSocket.CONNECTING;
        this._receiver = null;
        this._sender = null;
        this._socket = null;
        if (address !== null) {
          this._bufferedAmount = 0;
          this._isServer = false;
          this._redirects = 0;
          if (protocols === void 0) {
            if (!options || options.protocols === void 0) {
              protocols = [];
            } else if (Array.isArray(options.protocols)) {
              protocols = options.protocols;
            } else {
              protocols = [options.protocols];
            }
          } else if (!Array.isArray(protocols)) {
            if (typeof protocols === "object" && protocols !== null) {
              options = protocols;
              if (options.protocols === void 0) {
                protocols = [];
              } else if (Array.isArray(options.protocols)) {
                protocols = options.protocols;
              } else {
                protocols = [options.protocols];
              }
            } else {
              protocols = [protocols];
            }
          }
          options = initAsClient(this, address, protocols, options);
        } else {
          this._isServer = true;
        }
        if (options.autoPong) {
          this._autoPong = true;
          this._autoPongComplete = () => autoPongComplete(this);
          this._pendingAutoPongs = 0;
          this._maxPendingAutoPongs = options.maxPendingAutoPongs | 0;
        }
        this._closeTimeout = options.closeTimeout;
      }
      /**
       * For historical reasons, the custom "nodebuffer" type is used by the default
       * instead of "blob".
       *
       * @type {String}
       */
      get binaryType() {
        return this._binaryType;
      }
      set binaryType(type) {
        if (!BINARY_TYPES.includes(type)) return;
        this._binaryType = type;
        if (this._receiver) this._receiver._binaryType = type;
      }
      /**
       * @type {Number}
       */
      get bufferedAmount() {
        if (!this._socket) return this._bufferedAmount;
        return this._socket._writableState.length + this._sender._bufferedBytes;
      }
      /**
       * @type {String}
       */
      get extensions() {
        return Object.keys(this._extensions).join();
      }
      /**
       * @type {Boolean}
       */
      get isPaused() {
        return this._paused;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onclose() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onerror() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onopen() {
        return null;
      }
      /**
       * @type {Function}
       */
      /* istanbul ignore next */
      get onmessage() {
        return null;
      }
      /**
       * @type {String}
       */
      get protocol() {
        return this._protocol;
      }
      /**
       * @type {Number}
       */
      get readyState() {
        return this._readyState;
      }
      /**
       * @type {String}
       */
      get url() {
        return this._url;
      }
      /**
       * Set up the socket and the internal resources.
       *
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Object} options Options object
       * @param {Boolean} [options.allowSynchronousEvents=false] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {Function} [options.generateMask] The function used to generate the
       *     masking key
       * @param {Number} [options.maxBufferedChunks=0] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=0] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=0] The maximum allowed message size
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       * @private
       */
      setSocket(socket, head, options) {
        const receiver = new Receiver2({
          allowSynchronousEvents: options.allowSynchronousEvents,
          binaryType: this.binaryType,
          extensions: this._extensions,
          isServer: this._isServer,
          maxBufferedChunks: options.maxBufferedChunks,
          maxFragments: options.maxFragments,
          maxPayload: options.maxPayload,
          skipUTF8Validation: options.skipUTF8Validation
        });
        const sender = new Sender2(socket, this._extensions, options.generateMask);
        this._receiver = receiver;
        this._sender = sender;
        this._socket = socket;
        receiver[kWebSocket] = this;
        sender[kWebSocket] = this;
        socket[kWebSocket] = this;
        receiver.on("conclude", receiverOnConclude);
        receiver.on("drain", receiverOnDrain);
        receiver.on("error", receiverOnError);
        receiver.on("message", receiverOnMessage);
        receiver.on("ping", receiverOnPing);
        receiver.on("pong", receiverOnPong);
        sender.onerror = senderOnError;
        if (socket.setTimeout) socket.setTimeout(0);
        if (socket.setNoDelay) socket.setNoDelay();
        if (head.length > 0) socket.unshift(head);
        socket.on("close", socketOnClose);
        socket.on("data", socketOnData);
        socket.on("end", socketOnEnd);
        socket.on("error", socketOnError);
        this._readyState = _WebSocket.OPEN;
        this.emit("open");
      }
      /**
       * Emit the `'close'` event.
       *
       * @private
       */
      emitClose() {
        if (!this._socket) {
          this._readyState = _WebSocket.CLOSED;
          this.emit("close", this._closeCode, this._closeMessage);
          return;
        }
        if (this._extensions[PerMessageDeflate2.extensionName]) {
          this._extensions[PerMessageDeflate2.extensionName].cleanup();
        }
        this._receiver.removeAllListeners();
        this._readyState = _WebSocket.CLOSED;
        this.emit("close", this._closeCode, this._closeMessage);
      }
      /**
       * Start a closing handshake.
       *
       *          +----------+   +-----------+   +----------+
       *     - - -|ws.close()|-->|close frame|-->|ws.close()|- - -
       *    |     +----------+   +-----------+   +----------+     |
       *          +----------+   +-----------+         |
       * CLOSING  |ws.close()|<--|close frame|<--+-----+       CLOSING
       *          +----------+   +-----------+   |
       *    |           |                        |   +---+        |
       *                +------------------------+-->|fin| - - - -
       *    |         +---+                      |   +---+
       *     - - - - -|fin|<---------------------+
       *              +---+
       *
       * @param {Number} [code] Status code explaining why the connection is closing
       * @param {(String|Buffer)} [data] The reason why the connection is
       *     closing
       * @public
       */
      close(code, data) {
        if (this.readyState === _WebSocket.CLOSED) return;
        if (this.readyState === _WebSocket.CONNECTING) {
          const msg = "WebSocket was closed before the connection was established";
          abortHandshake(this, this._req, msg);
          return;
        }
        if (this.readyState === _WebSocket.CLOSING) {
          if (this._closeFrameSent && (this._closeFrameReceived || this._receiver._writableState.errorEmitted)) {
            this._socket.end();
          }
          return;
        }
        this._sender.close(code, data, !this._isServer, (err) => {
          if (err) return;
          this._closeFrameSent = true;
          if (this._closeFrameReceived || this._receiver._writableState.errorEmitted) {
            this._socket.end();
          }
        });
        this._readyState = _WebSocket.CLOSING;
        setCloseTimer(this);
      }
      /**
       * Pause the socket.
       *
       * @public
       */
      pause() {
        if (this.readyState === _WebSocket.CONNECTING || this.readyState === _WebSocket.CLOSED) {
          return;
        }
        this._paused = true;
        this._socket.pause();
      }
      /**
       * Send a ping.
       *
       * @param {*} [data] The data to send
       * @param {Boolean} [mask] Indicates whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when the ping is sent
       * @public
       */
      ping(data, mask, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof data === "function") {
          cb = data;
          data = mask = void 0;
        } else if (typeof mask === "function") {
          cb = mask;
          mask = void 0;
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        if (mask === void 0) mask = !this._isServer;
        this._sender.ping(data || EMPTY_BUFFER, mask, cb);
      }
      /**
       * Send a pong.
       *
       * @param {*} [data] The data to send
       * @param {Boolean} [mask] Indicates whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when the pong is sent
       * @public
       */
      pong(data, mask, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof data === "function") {
          cb = data;
          data = mask = void 0;
        } else if (typeof mask === "function") {
          cb = mask;
          mask = void 0;
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        if (mask === void 0) mask = !this._isServer;
        this._sender.pong(data || EMPTY_BUFFER, mask, cb);
      }
      /**
       * Resume the socket.
       *
       * @public
       */
      resume() {
        if (this.readyState === _WebSocket.CONNECTING || this.readyState === _WebSocket.CLOSED) {
          return;
        }
        this._paused = false;
        if (!this._receiver._writableState.needDrain) this._socket.resume();
      }
      /**
       * Send a data message.
       *
       * @param {*} data The message to send
       * @param {Object} [options] Options object
       * @param {Boolean} [options.binary] Specifies whether `data` is binary or
       *     text
       * @param {Boolean} [options.compress] Specifies whether or not to compress
       *     `data`
       * @param {Boolean} [options.fin=true] Specifies whether the fragment is the
       *     last one
       * @param {Boolean} [options.mask] Specifies whether or not to mask `data`
       * @param {Function} [cb] Callback which is executed when data is written out
       * @public
       */
      send(data, options, cb) {
        if (this.readyState === _WebSocket.CONNECTING) {
          throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
        }
        if (typeof options === "function") {
          cb = options;
          options = {};
        }
        if (typeof data === "number") data = data.toString();
        if (this.readyState !== _WebSocket.OPEN) {
          sendAfterClose(this, data, cb);
          return;
        }
        const opts = {
          binary: typeof data !== "string",
          mask: !this._isServer,
          compress: true,
          fin: true,
          ...options
        };
        if (!this._extensions[PerMessageDeflate2.extensionName]) {
          opts.compress = false;
        }
        this._sender.send(data || EMPTY_BUFFER, opts, cb);
      }
      /**
       * Forcibly close the connection.
       *
       * @public
       */
      terminate() {
        if (this.readyState === _WebSocket.CLOSED) return;
        if (this.readyState === _WebSocket.CONNECTING) {
          const msg = "WebSocket was closed before the connection was established";
          abortHandshake(this, this._req, msg);
          return;
        }
        if (this._socket) {
          this._readyState = _WebSocket.CLOSING;
          this._socket.destroy();
        }
      }
    };
    Object.defineProperty(WebSocket2, "CONNECTING", {
      enumerable: true,
      value: readyStates.indexOf("CONNECTING")
    });
    Object.defineProperty(WebSocket2.prototype, "CONNECTING", {
      enumerable: true,
      value: readyStates.indexOf("CONNECTING")
    });
    Object.defineProperty(WebSocket2, "OPEN", {
      enumerable: true,
      value: readyStates.indexOf("OPEN")
    });
    Object.defineProperty(WebSocket2.prototype, "OPEN", {
      enumerable: true,
      value: readyStates.indexOf("OPEN")
    });
    Object.defineProperty(WebSocket2, "CLOSING", {
      enumerable: true,
      value: readyStates.indexOf("CLOSING")
    });
    Object.defineProperty(WebSocket2.prototype, "CLOSING", {
      enumerable: true,
      value: readyStates.indexOf("CLOSING")
    });
    Object.defineProperty(WebSocket2, "CLOSED", {
      enumerable: true,
      value: readyStates.indexOf("CLOSED")
    });
    Object.defineProperty(WebSocket2.prototype, "CLOSED", {
      enumerable: true,
      value: readyStates.indexOf("CLOSED")
    });
    [
      "binaryType",
      "bufferedAmount",
      "extensions",
      "isPaused",
      "protocol",
      "readyState",
      "url"
    ].forEach((property) => {
      Object.defineProperty(WebSocket2.prototype, property, { enumerable: true });
    });
    ["open", "error", "close", "message"].forEach((method) => {
      Object.defineProperty(WebSocket2.prototype, `on${method}`, {
        enumerable: true,
        get() {
          for (const listener of this.listeners(method)) {
            if (listener[kForOnEventAttribute]) return listener[kListener];
          }
          return null;
        },
        set(handler) {
          for (const listener of this.listeners(method)) {
            if (listener[kForOnEventAttribute]) {
              this.removeListener(method, listener);
              break;
            }
          }
          if (typeof handler !== "function") return;
          this.addEventListener(method, handler, {
            [kForOnEventAttribute]: true
          });
        }
      });
    });
    WebSocket2.prototype.addEventListener = addEventListener;
    WebSocket2.prototype.removeEventListener = removeEventListener;
    module.exports = WebSocket2;
    function initAsClient(websocket, address, protocols, options) {
      const opts = {
        allowSynchronousEvents: true,
        autoPong: true,
        closeTimeout: CLOSE_TIMEOUT,
        protocolVersion: protocolVersions[1],
        maxBufferedChunks: 256 * 1024,
        maxFragments: 16 * 1024,
        maxPayload: 100 * 1024 * 1024,
        maxPendingAutoPongs: 60,
        skipUTF8Validation: false,
        perMessageDeflate: true,
        followRedirects: false,
        maxRedirects: 10,
        ...options,
        socketPath: void 0,
        hostname: void 0,
        protocol: void 0,
        protocols: void 0,
        timeout: void 0,
        method: "GET",
        host: void 0,
        path: void 0,
        port: void 0
      };
      if (!protocolVersions.includes(opts.protocolVersion)) {
        throw new RangeError(
          `Unsupported protocol version: ${opts.protocolVersion} (supported versions: ${protocolVersions.join(", ")})`
        );
      }
      let parsedUrl;
      if (address instanceof URL2) {
        parsedUrl = address;
      } else {
        try {
          parsedUrl = new URL2(address);
        } catch {
          throw new SyntaxError(`Invalid URL: ${address}`);
        }
      }
      if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
        parsedUrl = new URL2(parsedUrl);
        parsedUrl.protocol = parsedUrl.protocol === "http:" ? "ws:" : "wss:";
      }
      websocket._url = parsedUrl.href;
      const isSecure = parsedUrl.protocol === "wss:";
      const isIpcUrl = parsedUrl.protocol === "ws+unix:";
      let invalidUrlMessage;
      if (parsedUrl.protocol !== "ws:" && !isSecure && !isIpcUrl) {
        invalidUrlMessage = `The URL's protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"`;
      } else if (isIpcUrl && !parsedUrl.pathname) {
        invalidUrlMessage = "The URL's pathname is empty";
      } else if (parsedUrl.hash) {
        invalidUrlMessage = "The URL contains a fragment identifier";
      }
      if (invalidUrlMessage) {
        const err = new SyntaxError(invalidUrlMessage);
        if (websocket._redirects === 0) {
          throw err;
        } else {
          emitErrorAndClose(websocket, err);
          return;
        }
      }
      const defaultPort = isSecure ? 443 : 80;
      const key = randomBytes3(16).toString("base64");
      const request = isSecure ? https.request : http.request;
      const protocolSet = /* @__PURE__ */ new Set();
      let perMessageDeflate;
      opts.createConnection = opts.createConnection || (isSecure ? tlsConnect : netConnect);
      opts.defaultPort = opts.defaultPort || defaultPort;
      opts.port = parsedUrl.port || defaultPort;
      opts.host = parsedUrl.hostname.startsWith("[") ? parsedUrl.hostname.slice(1, -1) : parsedUrl.hostname;
      opts.headers = {
        ...opts.headers,
        "Sec-WebSocket-Version": opts.protocolVersion,
        "Sec-WebSocket-Key": key,
        Connection: "Upgrade",
        Upgrade: "websocket"
      };
      opts.path = parsedUrl.pathname + parsedUrl.search;
      opts.timeout = opts.handshakeTimeout;
      if (opts.perMessageDeflate) {
        perMessageDeflate = new PerMessageDeflate2({
          ...opts.perMessageDeflate,
          isServer: false,
          maxPayload: opts.maxPayload
        });
        opts.headers["Sec-WebSocket-Extensions"] = format({
          [PerMessageDeflate2.extensionName]: perMessageDeflate.offer()
        });
      }
      if (protocols.length) {
        for (const protocol of protocols) {
          if (typeof protocol !== "string" || !subprotocolRegex.test(protocol) || protocolSet.has(protocol)) {
            throw new SyntaxError(
              "An invalid or duplicated subprotocol was specified"
            );
          }
          protocolSet.add(protocol);
        }
        opts.headers["Sec-WebSocket-Protocol"] = protocols.join(",");
      }
      if (opts.origin) {
        if (opts.protocolVersion < 13) {
          opts.headers["Sec-WebSocket-Origin"] = opts.origin;
        } else {
          opts.headers.Origin = opts.origin;
        }
      }
      if (parsedUrl.username || parsedUrl.password) {
        const username = querystring.unescape(parsedUrl.username);
        const password = querystring.unescape(parsedUrl.password);
        opts.auth = `${username}:${password}`;
      }
      if (isIpcUrl) {
        const i = opts.path.indexOf(":");
        if (i === -1) {
          opts.socketPath = opts.path;
          opts.path = "";
        } else {
          opts.socketPath = opts.path.slice(0, i);
          opts.path = opts.path.slice(i + 1);
        }
      }
      let req;
      if (opts.followRedirects) {
        if (websocket._redirects === 0) {
          websocket._originalIpc = isIpcUrl;
          websocket._originalSecure = isSecure;
          websocket._originalHostOrSocketPath = isIpcUrl ? opts.socketPath : parsedUrl.host;
          const headers = options && options.headers;
          options = { ...options, headers: {} };
          if (headers) {
            for (const [key2, value] of Object.entries(headers)) {
              options.headers[key2.toLowerCase()] = value;
            }
          }
        } else if (websocket.listenerCount("redirect") === 0) {
          const isSameHost = isIpcUrl ? websocket._originalIpc ? opts.socketPath === websocket._originalHostOrSocketPath : false : websocket._originalIpc ? false : parsedUrl.host === websocket._originalHostOrSocketPath;
          if (!isSameHost || websocket._originalSecure && !isSecure) {
            delete opts.headers.authorization;
            delete opts.headers.cookie;
            if (!isSameHost) delete opts.headers.host;
            opts.auth = void 0;
          }
        }
        if (opts.auth && !options.headers.authorization) {
          options.headers.authorization = "Basic " + Buffer.from(opts.auth).toString("base64");
        }
        try {
          req = websocket._req = request(opts);
        } catch (err) {
          if (websocket._redirects === 0) throw err;
          emitErrorAndClose(websocket, err);
          return;
        }
        if (websocket._redirects) {
          websocket.emit("redirect", websocket.url, req);
        }
      } else {
        req = websocket._req = request(opts);
      }
      if (opts.timeout) {
        req.on("timeout", () => {
          abortHandshake(websocket, req, "Opening handshake has timed out");
        });
      }
      req.on("error", (err) => {
        if (req === null || req[kAborted]) return;
        req = websocket._req = null;
        emitErrorAndClose(websocket, err);
      });
      req.on("response", (res) => {
        const location = res.headers.location;
        const statusCode = res.statusCode;
        if (location && opts.followRedirects && statusCode >= 300 && statusCode < 400) {
          if (++websocket._redirects > opts.maxRedirects) {
            abortHandshake(websocket, req, "Maximum redirects exceeded");
            return;
          }
          req.abort();
          let addr;
          try {
            addr = new URL2(location, address);
          } catch (e) {
            const err = new SyntaxError(`Invalid URL: ${location}`);
            emitErrorAndClose(websocket, err);
            return;
          }
          initAsClient(websocket, addr, protocols, options);
        } else if (!websocket.emit("unexpected-response", req, res)) {
          abortHandshake(
            websocket,
            req,
            `Unexpected server response: ${res.statusCode}`
          );
        }
      });
      req.on("upgrade", (res, socket, head) => {
        websocket.emit("upgrade", res);
        if (websocket.readyState !== WebSocket2.CONNECTING) return;
        req = websocket._req = null;
        const upgrade = res.headers.upgrade;
        if (upgrade === void 0 || upgrade.toLowerCase() !== "websocket") {
          abortHandshake(websocket, socket, "Invalid Upgrade header");
          return;
        }
        const digest = createHash2("sha1").update(key + GUID).digest("base64");
        if (res.headers["sec-websocket-accept"] !== digest) {
          abortHandshake(websocket, socket, "Invalid Sec-WebSocket-Accept header");
          return;
        }
        const serverProt = res.headers["sec-websocket-protocol"];
        let protError;
        if (serverProt !== void 0) {
          if (!protocolSet.size) {
            protError = "Server sent a subprotocol but none was requested";
          } else if (!protocolSet.has(serverProt)) {
            protError = "Server sent an invalid subprotocol";
          }
        } else if (protocolSet.size) {
          protError = "Server sent no subprotocol";
        }
        if (protError) {
          abortHandshake(websocket, socket, protError);
          return;
        }
        if (serverProt) websocket._protocol = serverProt;
        const secWebSocketExtensions = res.headers["sec-websocket-extensions"];
        if (secWebSocketExtensions !== void 0) {
          if (!perMessageDeflate) {
            const message = "Server sent a Sec-WebSocket-Extensions header but no extension was requested";
            abortHandshake(websocket, socket, message);
            return;
          }
          let extensions;
          try {
            extensions = parse2(secWebSocketExtensions);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Extensions header";
            abortHandshake(websocket, socket, message);
            return;
          }
          const extensionNames = Object.keys(extensions);
          if (extensionNames.length !== 1 || extensionNames[0] !== PerMessageDeflate2.extensionName) {
            const message = "Server indicated an extension that was not requested";
            abortHandshake(websocket, socket, message);
            return;
          }
          try {
            perMessageDeflate.accept(extensions[PerMessageDeflate2.extensionName]);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Extensions header";
            abortHandshake(websocket, socket, message);
            return;
          }
          websocket._extensions[PerMessageDeflate2.extensionName] = perMessageDeflate;
        }
        websocket.setSocket(socket, head, {
          allowSynchronousEvents: opts.allowSynchronousEvents,
          generateMask: opts.generateMask,
          maxBufferedChunks: opts.maxBufferedChunks,
          maxFragments: opts.maxFragments,
          maxPayload: opts.maxPayload,
          skipUTF8Validation: opts.skipUTF8Validation
        });
      });
      if (opts.finishRequest) {
        opts.finishRequest(req, websocket);
      } else {
        req.end();
      }
      return opts;
    }
    function emitErrorAndClose(websocket, err) {
      websocket._readyState = WebSocket2.CLOSING;
      websocket._errorEmitted = true;
      websocket.emit("error", err);
      websocket.emitClose();
    }
    function netConnect(options) {
      options.path = options.socketPath;
      return net.connect(options);
    }
    function tlsConnect(options) {
      options.path = void 0;
      if (!options.servername && options.servername !== "") {
        options.servername = net.isIP(options.host) ? "" : options.host;
      }
      return tls.connect(options);
    }
    function abortHandshake(websocket, stream, message) {
      websocket._readyState = WebSocket2.CLOSING;
      const err = new Error(message);
      Error.captureStackTrace(err, abortHandshake);
      if (stream.setHeader) {
        stream[kAborted] = true;
        stream.abort();
        if (stream.socket && !stream.socket.destroyed) {
          stream.socket.destroy();
        }
        process.nextTick(emitErrorAndClose, websocket, err);
      } else {
        stream.destroy(err);
        stream.once("error", websocket.emit.bind(websocket, "error"));
        stream.once("close", websocket.emitClose.bind(websocket));
      }
    }
    function sendAfterClose(websocket, data, cb) {
      if (data) {
        const length = isBlob(data) ? data.size : toBuffer(data).length;
        if (websocket._socket) websocket._sender._bufferedBytes += length;
        else websocket._bufferedAmount += length;
      }
      if (cb) {
        const err = new Error(
          `WebSocket is not open: readyState ${websocket.readyState} (${readyStates[websocket.readyState]})`
        );
        process.nextTick(cb, err);
      }
    }
    function receiverOnConclude(code, reason) {
      const websocket = this[kWebSocket];
      websocket._closeFrameReceived = true;
      websocket._closeCode = code;
      if (reason.length === 0) {
        websocket._closeMessage = EMPTY_BUFFER;
      } else {
        websocket._closeMessage = Buffer.allocUnsafeSlow(reason.length);
        websocket._closeMessage.set(reason);
      }
      if (websocket._socket[kWebSocket] === void 0) return;
      websocket._socket.removeListener("data", socketOnData);
      process.nextTick(resume, websocket._socket);
      if (code === 1005) websocket.close();
      else websocket.close(code, reason);
    }
    function receiverOnDrain() {
      const websocket = this[kWebSocket];
      if (!websocket.isPaused) websocket._socket.resume();
    }
    function receiverOnError(err) {
      const websocket = this[kWebSocket];
      if (websocket._socket[kWebSocket] !== void 0) {
        websocket._socket.removeListener("data", socketOnData);
        process.nextTick(resume, websocket._socket);
        websocket.close(err[kStatusCode]);
      }
      if (!websocket._errorEmitted) {
        websocket._errorEmitted = true;
        websocket.emit("error", err);
      }
    }
    function receiverOnFinish() {
      this[kWebSocket].emitClose();
    }
    function receiverOnMessage(data, isBinary) {
      this[kWebSocket].emit("message", data, isBinary);
    }
    function receiverOnPing(data) {
      const websocket = this[kWebSocket];
      if (websocket._autoPong && websocket.readyState === WebSocket2.OPEN) {
        if (websocket._maxPendingAutoPongs > 0 && websocket._pendingAutoPongs >= websocket._maxPendingAutoPongs) {
          websocket.terminate();
        } else {
          websocket._pendingAutoPongs++;
          websocket.pong(data, !this._isServer, websocket._autoPongComplete);
        }
      }
      websocket.emit("ping", data);
    }
    function autoPongComplete(websocket) {
      websocket._pendingAutoPongs--;
    }
    function receiverOnPong(data) {
      this[kWebSocket].emit("pong", data);
    }
    function resume(stream) {
      stream.resume();
    }
    function senderOnError(err) {
      const websocket = this[kWebSocket];
      if (websocket.readyState === WebSocket2.CLOSED) return;
      if (websocket.readyState === WebSocket2.OPEN) {
        websocket._readyState = WebSocket2.CLOSING;
        setCloseTimer(websocket);
      }
      this._socket.end();
      if (!websocket._errorEmitted) {
        websocket._errorEmitted = true;
        websocket.emit("error", err);
      }
    }
    function setCloseTimer(websocket) {
      websocket._closeTimer = setTimeout(
        websocket._socket.destroy.bind(websocket._socket),
        websocket._closeTimeout
      );
    }
    function socketOnClose() {
      const websocket = this[kWebSocket];
      this.removeListener("close", socketOnClose);
      this.removeListener("data", socketOnData);
      this.removeListener("end", socketOnEnd);
      websocket._readyState = WebSocket2.CLOSING;
      if (!this._readableState.endEmitted && !websocket._closeFrameReceived && !websocket._receiver._writableState.errorEmitted && this._readableState.length !== 0) {
        const chunk = this.read(this._readableState.length);
        websocket._receiver.write(chunk);
      }
      websocket._receiver.end();
      this[kWebSocket] = void 0;
      clearTimeout(websocket._closeTimer);
      if (websocket._receiver._writableState.finished || websocket._receiver._writableState.errorEmitted) {
        websocket.emitClose();
      } else {
        websocket._receiver.on("error", receiverOnFinish);
        websocket._receiver.on("finish", receiverOnFinish);
      }
    }
    function socketOnData(chunk) {
      if (!this[kWebSocket]._receiver.write(chunk)) {
        this.pause();
      }
    }
    function socketOnEnd() {
      const websocket = this[kWebSocket];
      websocket._readyState = WebSocket2.CLOSING;
      websocket._receiver.end();
      this.end();
    }
    function socketOnError() {
      const websocket = this[kWebSocket];
      this.removeListener("error", socketOnError);
      this.on("error", NOOP);
      if (websocket) {
        websocket._readyState = WebSocket2.CLOSING;
        this.destroy();
      }
    }
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/stream.js
var require_stream = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/stream.js"(exports, module) {
    "use strict";
    var WebSocket2 = require_websocket();
    var { Duplex } = __require("stream");
    function emitClose(stream) {
      stream.emit("close");
    }
    function duplexOnEnd() {
      if (!this.destroyed && this._writableState.finished) {
        this.destroy();
      }
    }
    function duplexOnError(err) {
      this.removeListener("error", duplexOnError);
      this.destroy();
      if (this.listenerCount("error") === 0) {
        this.emit("error", err);
      }
    }
    function createWebSocketStream2(ws, options) {
      let terminateOnDestroy = true;
      const duplex = new Duplex({
        ...options,
        autoDestroy: false,
        emitClose: false,
        objectMode: false,
        writableObjectMode: false
      });
      ws.on("message", function message(msg, isBinary) {
        const data = !isBinary && duplex._readableState.objectMode ? msg.toString() : msg;
        if (!duplex.push(data)) ws.pause();
      });
      ws.once("error", function error(err) {
        if (duplex.destroyed) return;
        terminateOnDestroy = false;
        duplex.destroy(err);
      });
      ws.once("close", function close() {
        if (duplex.destroyed) return;
        duplex.push(null);
      });
      duplex._destroy = function(err, callback) {
        if (ws.readyState === ws.CLOSED) {
          callback(err);
          process.nextTick(emitClose, duplex);
          return;
        }
        let called = false;
        ws.once("error", function error(err2) {
          called = true;
          callback(err2);
        });
        ws.once("close", function close() {
          if (!called) callback(err);
          process.nextTick(emitClose, duplex);
        });
        if (terminateOnDestroy) ws.terminate();
      };
      duplex._final = function(callback) {
        if (ws.readyState === ws.CONNECTING) {
          ws.once("open", function open() {
            duplex._final(callback);
          });
          return;
        }
        if (ws._socket === null) return;
        if (ws._socket._writableState.finished) {
          callback();
          if (duplex._readableState.endEmitted) duplex.destroy();
        } else {
          ws._socket.once("finish", function finish() {
            callback();
          });
          ws.close();
        }
      };
      duplex._read = function() {
        if (ws.isPaused) ws.resume();
      };
      duplex._write = function(chunk, encoding, callback) {
        if (ws.readyState === ws.CONNECTING) {
          ws.once("open", function open() {
            duplex._write(chunk, encoding, callback);
          });
          return;
        }
        ws.send(chunk, callback);
      };
      duplex.on("end", duplexOnEnd);
      duplex.on("error", duplexOnError);
      return duplex;
    }
    module.exports = createWebSocketStream2;
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/subprotocol.js
var require_subprotocol = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/subprotocol.js"(exports, module) {
    "use strict";
    var { tokenChars } = require_validation();
    function parse2(header) {
      const protocols = /* @__PURE__ */ new Set();
      let start = -1;
      let end = -1;
      let i = 0;
      for (i; i < header.length; i++) {
        const code = header.charCodeAt(i);
        if (end === -1 && tokenChars[code] === 1) {
          if (start === -1) start = i;
        } else if (i !== 0 && (code === 32 || code === 9)) {
          if (end === -1 && start !== -1) end = i;
        } else if (code === 44) {
          if (start === -1) {
            throw new SyntaxError(`Unexpected character at index ${i}`);
          }
          if (end === -1) end = i;
          const protocol2 = header.slice(start, end);
          if (protocols.has(protocol2)) {
            throw new SyntaxError(`The "${protocol2}" subprotocol is duplicated`);
          }
          protocols.add(protocol2);
          start = end = -1;
        } else {
          throw new SyntaxError(`Unexpected character at index ${i}`);
        }
      }
      if (start === -1 || end !== -1) {
        throw new SyntaxError("Unexpected end of input");
      }
      const protocol = header.slice(start, i);
      if (protocols.has(protocol)) {
        throw new SyntaxError(`The "${protocol}" subprotocol is duplicated`);
      }
      protocols.add(protocol);
      return protocols;
    }
    module.exports = { parse: parse2 };
  }
});

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/websocket-server.js
var require_websocket_server = __commonJS({
  "../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib/websocket-server.js"(exports, module) {
    "use strict";
    var EventEmitter = __require("events");
    var http = __require("http");
    var { Duplex } = __require("stream");
    var { createHash: createHash2 } = __require("crypto");
    var extension2 = require_extension();
    var PerMessageDeflate2 = require_permessage_deflate();
    var subprotocol2 = require_subprotocol();
    var WebSocket2 = require_websocket();
    var { CLOSE_TIMEOUT, GUID, kWebSocket } = require_constants();
    var keyRegex = /^[+/0-9A-Za-z]{22}==$/;
    var RUNNING = 0;
    var CLOSING = 1;
    var CLOSED = 2;
    var WebSocketServer2 = class extends EventEmitter {
      /**
       * Create a `WebSocketServer` instance.
       *
       * @param {Object} options Configuration options
       * @param {Boolean} [options.allowSynchronousEvents=true] Specifies whether
       *     any of the `'message'`, `'ping'`, and `'pong'` events can be emitted
       *     multiple times in the same tick
       * @param {Boolean} [options.autoPong=true] Specifies whether or not to
       *     automatically send a pong in response to a ping
       * @param {Number} [options.backlog=511] The maximum length of the queue of
       *     pending connections
       * @param {Boolean} [options.clientTracking=true] Specifies whether or not to
       *     track clients
       * @param {Number} [options.closeTimeout=30000] Duration in milliseconds to
       *     wait for the closing handshake to finish after `websocket.close()` is
       *     called
       * @param {Function} [options.handleProtocols] A hook to handle protocols
       * @param {String} [options.host] The hostname where to bind the server
       * @param {Number} [options.maxBufferedChunks=262144] The maximum number of
       *     buffered data chunks
       * @param {Number} [options.maxFragments=16384] The maximum number of message
       *     fragments
       * @param {Number} [options.maxPayload=104857600] The maximum allowed message
       *     size
       * @param {Number} [options.maxPendingAutoPongs=60] The maximum number of
       *     pending automatic pongs
       * @param {Boolean} [options.noServer=false] Enable no server mode
       * @param {String} [options.path] Accept only connections matching this path
       * @param {(Boolean|Object)} [options.perMessageDeflate=false] Enable/disable
       *     permessage-deflate
       * @param {Number} [options.port] The port where to bind the server
       * @param {(http.Server|https.Server)} [options.server] A pre-created HTTP/S
       *     server to use
       * @param {Boolean} [options.skipUTF8Validation=false] Specifies whether or
       *     not to skip UTF-8 validation for text and close messages
       * @param {Function} [options.verifyClient] A hook to reject connections
       * @param {Function} [options.WebSocket=WebSocket] Specifies the `WebSocket`
       *     class to use. It must be the `WebSocket` class or class that extends it
       * @param {Function} [callback] A listener for the `listening` event
       */
      constructor(options, callback) {
        super();
        options = {
          allowSynchronousEvents: true,
          autoPong: true,
          maxBufferedChunks: 256 * 1024,
          maxFragments: 16 * 1024,
          maxPayload: 100 * 1024 * 1024,
          maxPendingAutoPongs: 60,
          skipUTF8Validation: false,
          perMessageDeflate: false,
          handleProtocols: null,
          clientTracking: true,
          closeTimeout: CLOSE_TIMEOUT,
          verifyClient: null,
          noServer: false,
          backlog: null,
          // use default (511 as implemented in net.js)
          server: null,
          host: null,
          path: null,
          port: null,
          WebSocket: WebSocket2,
          ...options
        };
        if (options.port == null && !options.server && !options.noServer || options.port != null && (options.server || options.noServer) || options.server && options.noServer) {
          throw new TypeError(
            'One and only one of the "port", "server", or "noServer" options must be specified'
          );
        }
        if (options.port != null) {
          this._server = http.createServer((req, res) => {
            const body = http.STATUS_CODES[426];
            res.writeHead(426, {
              "Content-Length": body.length,
              "Content-Type": "text/plain"
            });
            res.end(body);
          });
          this._server.listen(
            options.port,
            options.host,
            options.backlog,
            callback
          );
        } else if (options.server) {
          this._server = options.server;
        }
        if (this._server) {
          const emitConnection = this.emit.bind(this, "connection");
          this._removeListeners = addListeners(this._server, {
            listening: this.emit.bind(this, "listening"),
            error: this.emit.bind(this, "error"),
            upgrade: (req, socket, head) => {
              this.handleUpgrade(req, socket, head, emitConnection);
            }
          });
        }
        if (options.perMessageDeflate === true) options.perMessageDeflate = {};
        if (options.clientTracking) {
          this.clients = /* @__PURE__ */ new Set();
          this._shouldEmitClose = false;
        }
        this.options = options;
        this._state = RUNNING;
      }
      /**
       * Returns the bound address, the address family name, and port of the server
       * as reported by the operating system if listening on an IP socket.
       * If the server is listening on a pipe or UNIX domain socket, the name is
       * returned as a string.
       *
       * @return {(Object|String|null)} The address of the server
       * @public
       */
      address() {
        if (this.options.noServer) {
          throw new Error('The server is operating in "noServer" mode');
        }
        if (!this._server) return null;
        return this._server.address();
      }
      /**
       * Stop the server from accepting new connections and emit the `'close'` event
       * when all existing connections are closed.
       *
       * @param {Function} [cb] A one-time listener for the `'close'` event
       * @public
       */
      close(cb) {
        if (this._state === CLOSED) {
          if (cb) {
            this.once("close", () => {
              cb(new Error("The server is not running"));
            });
          }
          process.nextTick(emitClose, this);
          return;
        }
        if (cb) this.once("close", cb);
        if (this._state === CLOSING) return;
        this._state = CLOSING;
        if (this.options.noServer || this.options.server) {
          if (this._server) {
            this._removeListeners();
            this._removeListeners = this._server = null;
          }
          if (this.clients) {
            if (!this.clients.size) {
              process.nextTick(emitClose, this);
            } else {
              this._shouldEmitClose = true;
            }
          } else {
            process.nextTick(emitClose, this);
          }
        } else {
          const server = this._server;
          this._removeListeners();
          this._removeListeners = this._server = null;
          server.close(() => {
            emitClose(this);
          });
        }
      }
      /**
       * See if a given request should be handled by this server instance.
       *
       * @param {http.IncomingMessage} req Request object to inspect
       * @return {Boolean} `true` if the request is valid, else `false`
       * @public
       */
      shouldHandle(req) {
        if (this.options.path) {
          const index = req.url.indexOf("?");
          const pathname = index !== -1 ? req.url.slice(0, index) : req.url;
          if (pathname !== this.options.path) return false;
        }
        return true;
      }
      /**
       * Handle a HTTP Upgrade request.
       *
       * @param {http.IncomingMessage} req The request object
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Function} cb Callback
       * @public
       */
      handleUpgrade(req, socket, head, cb) {
        socket.on("error", socketOnError);
        const key = req.headers["sec-websocket-key"];
        const upgrade = req.headers.upgrade;
        const version = req.headers["sec-websocket-version"];
        if (req.method !== "GET") {
          const message = "Invalid HTTP method";
          abortHandshakeOrEmitwsClientError(this, req, socket, 405, message);
          return;
        }
        if (upgrade === void 0 || upgrade.toLowerCase() !== "websocket") {
          const message = "Invalid Upgrade header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
          return;
        }
        if (key === void 0 || !keyRegex.test(key)) {
          const message = "Missing or invalid Sec-WebSocket-Key header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
          return;
        }
        if (version !== "13" && version !== "8") {
          const message = "Missing or invalid Sec-WebSocket-Version header";
          abortHandshakeOrEmitwsClientError(this, req, socket, 400, message, {
            "Sec-WebSocket-Version": "13, 8"
          });
          return;
        }
        if (!this.shouldHandle(req)) {
          abortHandshake(socket, 400);
          return;
        }
        const secWebSocketProtocol = req.headers["sec-websocket-protocol"];
        let protocols = /* @__PURE__ */ new Set();
        if (secWebSocketProtocol !== void 0) {
          try {
            protocols = subprotocol2.parse(secWebSocketProtocol);
          } catch (err) {
            const message = "Invalid Sec-WebSocket-Protocol header";
            abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
            return;
          }
        }
        const secWebSocketExtensions = req.headers["sec-websocket-extensions"];
        const extensions = {};
        if (this.options.perMessageDeflate && secWebSocketExtensions !== void 0) {
          const perMessageDeflate = new PerMessageDeflate2({
            ...this.options.perMessageDeflate,
            isServer: true,
            maxPayload: this.options.maxPayload
          });
          try {
            const offers = extension2.parse(secWebSocketExtensions);
            if (offers[PerMessageDeflate2.extensionName]) {
              perMessageDeflate.accept(offers[PerMessageDeflate2.extensionName]);
              extensions[PerMessageDeflate2.extensionName] = perMessageDeflate;
            }
          } catch (err) {
            const message = "Invalid or unacceptable Sec-WebSocket-Extensions header";
            abortHandshakeOrEmitwsClientError(this, req, socket, 400, message);
            return;
          }
        }
        if (this.options.verifyClient) {
          const info = {
            origin: req.headers[`${version === "8" ? "sec-websocket-origin" : "origin"}`],
            secure: !!(req.socket.authorized || req.socket.encrypted),
            req
          };
          if (this.options.verifyClient.length === 2) {
            this.options.verifyClient(info, (verified, code, message, headers) => {
              if (!verified) {
                return abortHandshake(socket, code || 401, message, headers);
              }
              this.completeUpgrade(
                extensions,
                key,
                protocols,
                req,
                socket,
                head,
                cb
              );
            });
            return;
          }
          if (!this.options.verifyClient(info)) return abortHandshake(socket, 401);
        }
        this.completeUpgrade(extensions, key, protocols, req, socket, head, cb);
      }
      /**
       * Upgrade the connection to WebSocket.
       *
       * @param {Object} extensions The accepted extensions
       * @param {String} key The value of the `Sec-WebSocket-Key` header
       * @param {Set} protocols The subprotocols
       * @param {http.IncomingMessage} req The request object
       * @param {Duplex} socket The network socket between the server and client
       * @param {Buffer} head The first packet of the upgraded stream
       * @param {Function} cb Callback
       * @throws {Error} If called more than once with the same socket
       * @private
       */
      completeUpgrade(extensions, key, protocols, req, socket, head, cb) {
        if (!socket.readable || !socket.writable) return socket.destroy();
        if (socket[kWebSocket]) {
          throw new Error(
            "server.handleUpgrade() was called more than once with the same socket, possibly due to a misconfiguration"
          );
        }
        if (this._state > RUNNING) return abortHandshake(socket, 503);
        const digest = createHash2("sha1").update(key + GUID).digest("base64");
        const headers = [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${digest}`
        ];
        const ws = new this.options.WebSocket(null, void 0, this.options);
        if (protocols.size) {
          const protocol = this.options.handleProtocols ? this.options.handleProtocols(protocols, req) : protocols.values().next().value;
          if (protocol) {
            headers.push(`Sec-WebSocket-Protocol: ${protocol}`);
            ws._protocol = protocol;
          }
        }
        if (extensions[PerMessageDeflate2.extensionName]) {
          const params = extensions[PerMessageDeflate2.extensionName].params;
          const value = extension2.format({
            [PerMessageDeflate2.extensionName]: [params]
          });
          headers.push(`Sec-WebSocket-Extensions: ${value}`);
          ws._extensions = extensions;
        }
        this.emit("headers", headers, req);
        socket.write(headers.concat("\r\n").join("\r\n"));
        socket.removeListener("error", socketOnError);
        ws.setSocket(socket, head, {
          allowSynchronousEvents: this.options.allowSynchronousEvents,
          maxBufferedChunks: this.options.maxBufferedChunks,
          maxFragments: this.options.maxFragments,
          maxPayload: this.options.maxPayload,
          skipUTF8Validation: this.options.skipUTF8Validation
        });
        if (this.clients) {
          this.clients.add(ws);
          ws.on("close", () => {
            this.clients.delete(ws);
            if (this._shouldEmitClose && !this.clients.size) {
              process.nextTick(emitClose, this);
            }
          });
        }
        cb(ws, req);
      }
    };
    module.exports = WebSocketServer2;
    function addListeners(server, map) {
      for (const event of Object.keys(map)) server.on(event, map[event]);
      return function removeListeners() {
        for (const event of Object.keys(map)) {
          server.removeListener(event, map[event]);
        }
      };
    }
    function emitClose(server) {
      server._state = CLOSED;
      server.emit("close");
    }
    function socketOnError() {
      this.destroy();
    }
    function abortHandshake(socket, code, message, headers) {
      message = message || http.STATUS_CODES[code];
      headers = {
        Connection: "close",
        "Content-Type": "text/html",
        "Content-Length": Buffer.byteLength(message),
        ...headers
      };
      socket.once("finish", socket.destroy);
      socket.end(
        `HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r
` + Object.keys(headers).map((h) => `${h}: ${headers[h]}`).join("\r\n") + "\r\n\r\n" + message
      );
    }
    function abortHandshakeOrEmitwsClientError(server, req, socket, code, message, headers) {
      if (server.listenerCount("wsClientError")) {
        const err = new Error(message);
        Error.captureStackTrace(err, abortHandshakeOrEmitwsClientError);
        server.emit("wsClientError", err, socket, req);
      } else {
        abortHandshake(socket, code, message, headers);
      }
    }
  }
});

// ../protocol/dist/capability.js
var PROTOCOL_VERSION = "2.0.0";

// ../protocol/dist/access.js
var DEFAULT_TENANT_ID = "default";
var KEY_SEP = "\0";
var ANY_TARGET_TAG = "A";
function normalizeTenantId(tenantId) {
  if (tenantId === void 0)
    return DEFAULT_TENANT_ID;
  const trimmed = tenantId.trim();
  if (trimmed.length === 0)
    return DEFAULT_TENANT_ID;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new Error("INVALID_TENANT_ID: tenantId must not contain control characters");
    }
  }
  return trimmed;
}
function extractSingleSegmentPrefix(candidate) {
  if (!candidate)
    return void 0;
  const sepIdx = Math.max(candidate.lastIndexOf("."), candidate.lastIndexOf("/"));
  if (sepIdx < 0 || sepIdx >= candidate.length - 1)
    return void 0;
  return candidate.slice(0, sepIdx + 1);
}
function makeActionScopePrefix(tenant, nodeId, targetNodeId) {
  const targetTag = targetNodeId !== void 0 ? `T:${targetNodeId}` : ANY_TARGET_TAG;
  return `${tenant}${KEY_SEP}${nodeId}${KEY_SEP}${targetTag}`;
}
function makeAgentToolScopePrefix(tenant, nodeId) {
  return `${tenant}${KEY_SEP}${nodeId}`;
}
function isCompiledPolicy(policy) {
  return Boolean(policy && "__compiled" in policy && policy.__compiled === true);
}
function compileAccessPolicy(policy) {
  const normalizedPolicy = policy ?? { rules: [] };
  const allowWildcardAll = Boolean(normalizedPolicy.allowWildcardAll);
  const exactActions = /* @__PURE__ */ new Set();
  const prefixWildcards = /* @__PURE__ */ new Set();
  const wildcardAllActions = /* @__PURE__ */ new Set();
  const exactAgentTools = /* @__PURE__ */ new Set();
  const prefixAgentTools = /* @__PURE__ */ new Set();
  const wildcardAllAgentTools = /* @__PURE__ */ new Set();
  if (Array.isArray(normalizedPolicy.rules)) {
    for (const rule of normalizedPolicy.rules) {
      const tenant = normalizeTenantId(rule.tenantId);
      const actionScope = makeActionScopePrefix(tenant, rule.nodeId, rule.targetNodeId);
      if (Array.isArray(rule.allowActions)) {
        for (const pat of rule.allowActions) {
          if (!pat)
            continue;
          if (pat === "*") {
            if (allowWildcardAll)
              wildcardAllActions.add(actionScope);
            continue;
          }
          if (pat.endsWith(".*") || pat.endsWith("/*")) {
            prefixWildcards.add(`${actionScope}${KEY_SEP}${pat.slice(0, -1)}`);
          } else {
            exactActions.add(`${actionScope}${KEY_SEP}${pat}`);
          }
        }
      }
      if (Array.isArray(rule.allowAgentTools)) {
        const toolScope = makeAgentToolScopePrefix(tenant, rule.nodeId);
        for (const pat of rule.allowAgentTools) {
          if (!pat)
            continue;
          if (pat === "*") {
            if (allowWildcardAll)
              wildcardAllAgentTools.add(toolScope);
            continue;
          }
          if (pat.endsWith(".*") || pat.endsWith("/*")) {
            prefixAgentTools.add(`${toolScope}${KEY_SEP}${pat.slice(0, -1)}`);
          } else {
            exactAgentTools.add(`${toolScope}${KEY_SEP}${pat}`);
          }
        }
      }
    }
  }
  return {
    __compiled: true,
    policy: normalizedPolicy,
    allowWildcardAll,
    exactActions,
    prefixWildcards,
    wildcardAllActions,
    exactAgentTools,
    prefixAgentTools,
    wildcardAllAgentTools
  };
}
function matchActionPattern(pattern, candidate, allowWildcardAll = false) {
  if (!pattern || !candidate)
    return false;
  if (pattern === "*")
    return allowWildcardAll;
  if (pattern === candidate)
    return true;
  if (pattern.endsWith(".*") || pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    if (!candidate.startsWith(prefix))
      return false;
    const rest = candidate.slice(prefix.length);
    return rest.length > 0 && !rest.includes(".") && !rest.includes("/");
  }
  return false;
}
function matchesCompiledActionScope(compiled, scope, action, prefix) {
  if (compiled.allowWildcardAll && compiled.wildcardAllActions.has(scope)) {
    return true;
  }
  if (compiled.exactActions.has(`${scope}${KEY_SEP}${action}`)) {
    return true;
  }
  if (prefix !== void 0 && compiled.prefixWildcards.has(`${scope}${KEY_SEP}${prefix}`)) {
    return true;
  }
  return false;
}
function evaluateAccess(policy, principal, action, targetNodeId) {
  if (principal.trustTier === "owner-inproc") {
    return { kind: "allow" };
  }
  if (!policy) {
    return { kind: "deny", reason: "no-allow" };
  }
  const principalTenant = normalizeTenantId(principal.tenantId);
  if (isCompiledPolicy(policy)) {
    const prefix = extractSingleSegmentPrefix(action);
    const anyScope = makeActionScopePrefix(principalTenant, principal.nodeId, void 0);
    if (matchesCompiledActionScope(policy, anyScope, action, prefix)) {
      return { kind: "allow" };
    }
    if (targetNodeId !== void 0) {
      const targetScope = makeActionScopePrefix(principalTenant, principal.nodeId, targetNodeId);
      if (matchesCompiledActionScope(policy, targetScope, action, prefix)) {
        return { kind: "allow" };
      }
    }
    return { kind: "deny", reason: "no-allow" };
  }
  if (!Array.isArray(policy.rules)) {
    return { kind: "deny", reason: "no-allow" };
  }
  const allowWildcardAll = Boolean(policy.allowWildcardAll);
  for (const rule of policy.rules) {
    if (rule.nodeId !== principal.nodeId)
      continue;
    if (normalizeTenantId(rule.tenantId) !== principalTenant)
      continue;
    if (rule.targetNodeId !== void 0 && rule.targetNodeId !== targetNodeId)
      continue;
    for (const pat of rule.allowActions) {
      if (matchActionPattern(pat, action, allowWildcardAll)) {
        return { kind: "allow" };
      }
    }
  }
  return { kind: "deny", reason: "no-allow" };
}
function isAgentToolAllowed(policy, nodeId, cap, tenantId) {
  if (cap.kind !== "command" || cap.exposeToAgent !== true) {
    return false;
  }
  if (!policy) {
    return false;
  }
  const targetTenant = normalizeTenantId(tenantId);
  if (isCompiledPolicy(policy)) {
    const scope = makeAgentToolScopePrefix(targetTenant, nodeId);
    if (policy.allowWildcardAll && policy.wildcardAllAgentTools.has(scope)) {
      return true;
    }
    if (policy.exactAgentTools.has(`${scope}${KEY_SEP}${cap.id}`)) {
      return true;
    }
    const prefix = extractSingleSegmentPrefix(cap.id);
    if (prefix !== void 0 && policy.prefixAgentTools.has(`${scope}${KEY_SEP}${prefix}`)) {
      return true;
    }
    return false;
  }
  if (!Array.isArray(policy.rules)) {
    return false;
  }
  const allowWildcardAll = Boolean(policy.allowWildcardAll);
  for (const rule of policy.rules) {
    if (rule.nodeId !== nodeId)
      continue;
    if (normalizeTenantId(rule.tenantId) !== targetTenant)
      continue;
    if (!Array.isArray(rule.allowAgentTools))
      continue;
    for (const pat of rule.allowAgentTools) {
      if (matchActionPattern(pat, cap.id, allowWildcardAll)) {
        return true;
      }
    }
  }
  return false;
}
function createTenantIsolationGuard() {
  const guard = (req) => {
    if (req.principal.trustTier === "owner-inproc" && req.principal.tenantId === void 0) {
      return { kind: "abstain" };
    }
    if (req.targetTenantId === void 0) {
      return { kind: "deny", reason: "cross-tenant-forbidden" };
    }
    try {
      if (normalizeTenantId(req.principal.tenantId) !== normalizeTenantId(req.targetTenantId)) {
        return { kind: "deny", reason: "cross-tenant-forbidden" };
      }
    } catch {
      return { kind: "deny", reason: "cross-tenant-forbidden" };
    }
    return { kind: "abstain" };
  };
  guard.phase = "both";
  return guard;
}
async function runMonotonicGuards(guards, req) {
  for (const guard of guards) {
    if (req.phase !== void 0 && guard.phase !== void 0 && guard.phase !== "both" && guard.phase !== req.phase) {
      continue;
    }
    const decision = await guard(req);
    if (decision.kind === "deny") {
      return { kind: "deny", reason: decision.reason };
    }
  }
  return { kind: "allow" };
}

// ../protocol/dist/validation.js
var MAX_ID_LENGTH = 128;
var MAX_IDEMPOTENCY_KEY_LENGTH = 128;
var MAX_NAME_LENGTH = 128;
var MAX_VERSION_LENGTH = 128;
var MAX_DESCRIPTION_LENGTH = 512;
var MAX_PROVIDES_COUNT = 128;
var MAX_REQUIRES_COUNT = 128;
var MAX_AUTH_TOKEN_LENGTH = 1024;
var SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
var TRUST_TIERS = /* @__PURE__ */ new Set(["owner-inproc", "isolated-proc", "remote-node"]);
var CAP_KINDS = /* @__PURE__ */ new Set(["command", "state", "event", "stream"]);
var SIDE_EFFECTS = /* @__PURE__ */ new Set(["none", "read", "write", "physical"]);
var STREAM_ENCODINGS = /* @__PURE__ */ new Set(["json", "utf8", "base64"]);
var STREAM_ACTIONS = /* @__PURE__ */ new Set(["open", "close", "pause", "resume"]);
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isSafeId(value) {
  return typeof value === "string" && value.length <= MAX_ID_LENGTH && SAFE_ID_RE.test(value);
}
function isNonEmptyString(value, maxLength) {
  return typeof value === "string" && value.trim().length > 0 && (maxLength === void 0 || value.length <= maxLength);
}
function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function validateCapability(raw, idx) {
  if (!isRecord(raw)) {
    return { ok: false, error: `provides[${idx}] must be an object` };
  }
  if (!isSafeId(raw.id)) {
    return { ok: false, error: `provides[${idx}].id is invalid` };
  }
  if (typeof raw.kind !== "string" || !CAP_KINDS.has(raw.kind)) {
    return { ok: false, error: `provides[${idx}].kind is invalid` };
  }
  if (typeof raw.description !== "string" || raw.description.length > MAX_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      error: `provides[${idx}].description must be a string <= ${MAX_DESCRIPTION_LENGTH} chars`
    };
  }
  if (raw.exposeToAgent !== void 0 && typeof raw.exposeToAgent !== "boolean") {
    return { ok: false, error: `provides[${idx}].exposeToAgent must be a boolean` };
  }
  if (raw.sideEffects !== void 0 && (typeof raw.sideEffects !== "string" || !SIDE_EFFECTS.has(raw.sideEffects))) {
    return { ok: false, error: `provides[${idx}].sideEffects is invalid` };
  }
  if (raw.inputSchema !== void 0 && !isRecord(raw.inputSchema)) {
    return { ok: false, error: `provides[${idx}].inputSchema must be an object` };
  }
  if (raw.outputSchema !== void 0 && !isRecord(raw.outputSchema)) {
    return { ok: false, error: `provides[${idx}].outputSchema must be an object` };
  }
  return {
    ok: true,
    value: raw
  };
}
function validateNodeManifest(raw) {
  if (!isRecord(raw)) {
    return { ok: false, error: "manifest must be an object" };
  }
  if (!isNonEmptyString(raw.protocolVersion, MAX_VERSION_LENGTH)) {
    return { ok: false, error: "manifest.protocolVersion is required" };
  }
  if (raw.protocolVersion.split(".")[0] !== PROTOCOL_VERSION.split(".")[0]) {
    return {
      ok: false,
      error: `incompatible protocolVersion major: ${raw.protocolVersion} (expected ${PROTOCOL_VERSION})`
    };
  }
  if (!isSafeId(raw.nodeId)) {
    return { ok: false, error: "manifest.nodeId is invalid" };
  }
  if (!isNonEmptyString(raw.name, MAX_NAME_LENGTH)) {
    return { ok: false, error: `manifest.name is required (<= ${MAX_NAME_LENGTH} chars)` };
  }
  if (!isNonEmptyString(raw.version, MAX_VERSION_LENGTH)) {
    return { ok: false, error: `manifest.version is required (<= ${MAX_VERSION_LENGTH} chars)` };
  }
  if (typeof raw.trustTier !== "string" || !TRUST_TIERS.has(raw.trustTier)) {
    return { ok: false, error: "manifest.trustTier is invalid" };
  }
  if (!Array.isArray(raw.provides)) {
    return { ok: false, error: "manifest.provides must be an array" };
  }
  if (raw.provides.length > MAX_PROVIDES_COUNT) {
    return { ok: false, error: `manifest.provides exceeds max ${MAX_PROVIDES_COUNT} entries` };
  }
  const seenCaps = /* @__PURE__ */ new Set();
  for (let i = 0; i < raw.provides.length; i++) {
    const res = validateCapability(raw.provides[i], i);
    if (!res.ok || !res.value) {
      return { ok: false, error: res.error };
    }
    if (seenCaps.has(res.value.id)) {
      return { ok: false, error: `duplicate capability id: ${res.value.id}` };
    }
    seenCaps.add(res.value.id);
  }
  if (raw.requires !== void 0) {
    if (!Array.isArray(raw.requires) || raw.requires.length > MAX_REQUIRES_COUNT || !raw.requires.every(isSafeId)) {
      return { ok: false, error: "manifest.requires must be an array of safe identifiers" };
    }
  }
  if (raw.optionalRequires !== void 0) {
    if (!Array.isArray(raw.optionalRequires) || raw.optionalRequires.length > MAX_REQUIRES_COUNT || !raw.optionalRequires.every(isSafeId)) {
      return { ok: false, error: "manifest.optionalRequires must be an array of safe identifiers" };
    }
  }
  return { ok: true, value: raw };
}
function validateWireFrame(raw) {
  if (!isRecord(raw) || !isNonEmptyString(raw.type, MAX_ID_LENGTH)) {
    return { ok: false, error: "frame must be an object with a non-empty type" };
  }
  switch (raw.type) {
    case "hello": {
      const m = validateNodeManifest(raw.manifest);
      if (!m.ok)
        return { ok: false, error: m.error };
      if (raw.authToken !== void 0 && (typeof raw.authToken !== "string" || raw.authToken.length > MAX_AUTH_TOKEN_LENGTH)) {
        return { ok: false, error: "hello.authToken must be a bounded string" };
      }
      return { ok: true, value: raw };
    }
    case "hello:ack": {
      if (typeof raw.ok !== "boolean" || !isNonEmptyString(raw.protocolVersion, MAX_VERSION_LENGTH)) {
        return { ok: false, error: "hello:ack requires boolean ok and protocolVersion" };
      }
      return { ok: true, value: raw };
    }
    case "rpc:req": {
      if (!isNonEmptyString(raw.id, MAX_ID_LENGTH) || !isSafeId(raw.method)) {
        return { ok: false, error: "rpc:req requires bounded id and safe method" };
      }
      if (raw.targetNodeId !== void 0 && !isSafeId(raw.targetNodeId)) {
        return { ok: false, error: "rpc:req.targetNodeId is invalid" };
      }
      return { ok: true, value: raw };
    }
    case "rpc:res": {
      if (!isNonEmptyString(raw.id, MAX_ID_LENGTH) || typeof raw.ok !== "boolean") {
        return { ok: false, error: "rpc:res requires bounded id and boolean ok" };
      }
      return { ok: true, value: raw };
    }
    case "state:sub":
    case "state:unsub": {
      if (!isSafeId(raw.nodeId) || !isSafeId(raw.key)) {
        return { ok: false, error: `${raw.type} requires safe nodeId and key` };
      }
      return { ok: true, value: raw };
    }
    case "state:snapshot":
    case "state:patch": {
      if (!isSafeId(raw.nodeId) || !isSafeId(raw.key) || !isFiniteNumber(raw.version)) {
        return { ok: false, error: `${raw.type} requires safe nodeId, key, and finite numeric version` };
      }
      return { ok: true, value: raw };
    }
    case "event:pub": {
      if (!isRecord(raw.envelope)) {
        return { ok: false, error: "event:pub requires envelope object" };
      }
      const env = raw.envelope;
      if (!isSafeId(env.channelId) || !isFiniteNumber(env.seq) || !isNonEmptyString(env.idempotencyKey, MAX_IDEMPOTENCY_KEY_LENGTH) || !isSafeId(env.topic) || !isSafeId(env.sourceNodeId) || !isFiniteNumber(env.ts)) {
        return { ok: false, error: "event:pub envelope fields are invalid" };
      }
      return { ok: true, value: raw };
    }
    case "event:resume": {
      if (!isSafeId(raw.channelId) || !isFiniteNumber(raw.afterSeq)) {
        return { ok: false, error: "event:resume requires safe channelId and finite numeric afterSeq" };
      }
      return { ok: true, value: raw };
    }
    case "event:ack": {
      if (!isSafeId(raw.channelId) || !isFiniteNumber(raw.seq)) {
        return { ok: false, error: "event:ack requires safe channelId and finite numeric seq" };
      }
      return { ok: true, value: raw };
    }
    case "stream:data": {
      if (!isSafeId(raw.channelId) || !isSafeId(raw.streamId) || !isFiniteNumber(raw.seq) || typeof raw.encoding !== "string" || !STREAM_ENCODINGS.has(raw.encoding)) {
        return { ok: false, error: "stream:data fields are invalid" };
      }
      return { ok: true, value: raw };
    }
    case "stream:ctrl": {
      if (!isSafeId(raw.channelId) || !isSafeId(raw.streamId) || typeof raw.action !== "string" || !STREAM_ACTIONS.has(raw.action)) {
        return { ok: false, error: "stream:ctrl fields are invalid" };
      }
      if (raw.targetNodeId !== void 0 && !isSafeId(raw.targetNodeId)) {
        return { ok: false, error: "stream:ctrl.targetNodeId is invalid" };
      }
      if (raw.maxHz !== void 0 && (!isFiniteNumber(raw.maxHz) || raw.maxHz <= 0)) {
        return { ok: false, error: "stream:ctrl.maxHz must be a positive finite number" };
      }
      return { ok: true, value: raw };
    }
    case "ping":
    case "pong": {
      if (!isFiniteNumber(raw.ts)) {
        return { ok: false, error: `${raw.type} requires finite numeric ts` };
      }
      return { ok: true, value: raw };
    }
    default:
      return { ok: false, error: `unknown frame type: ${raw.type}` };
  }
}

// ../protocol/dist/approval-ledger.js
var MAX_JCS_DEPTH = 64;
function compareUtf16CodeUnits(a, b) {
  if (a === b)
    return 0;
  return a < b ? -1 : 1;
}
function serializeJcsNode(value, depth, seen) {
  if (depth > MAX_JCS_DEPTH) {
    throw new Error(`JCS_MAX_DEPTH_EXCEEDED: nesting exceeds ${MAX_JCS_DEPTH}`);
  }
  if (value === null)
    return "null";
  const kind = typeof value;
  if (kind === "boolean")
    return value ? "true" : "false";
  if (kind === "string")
    return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("JCS_INVALID_NUMBER: non-finite numbers are forbidden by RFC 8785");
    }
    if (Object.is(value, -0))
      return "0";
    return JSON.stringify(value);
  }
  if (kind === "undefined" || kind === "bigint" || kind === "symbol" || kind === "function") {
    throw new Error(`JCS_UNSUPPORTED_VALUE: cannot canonicalize value of type "${kind}"`);
  }
  const obj = value;
  if (seen.has(obj)) {
    throw new Error("JCS_CIRCULAR_REFERENCE: circular structures cannot be canonicalized");
  }
  if (typeof obj.toJSON === "function") {
    const converted = obj.toJSON();
    if (converted !== obj) {
      return serializeJcsNode(converted, depth + 1, seen);
    }
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts = [];
      for (let i = 0; i < obj.length; i += 1) {
        const elem = obj[i];
        if (elem === void 0 || typeof elem === "function" || typeof elem === "symbol") {
          parts.push("null");
        } else {
          parts.push(serializeJcsNode(elem, depth + 1, seen));
        }
      }
      return `[${parts.join(",")}]`;
    }
    const keys = Object.keys(obj).sort(compareUtf16CodeUnits);
    const pairs = [];
    for (const key of keys) {
      const propVal = obj[key];
      if (propVal === void 0 || typeof propVal === "function" || typeof propVal === "symbol") {
        continue;
      }
      pairs.push(`${JSON.stringify(key)}:${serializeJcsNode(propVal, depth + 1, seen)}`);
    }
    return `{${pairs.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}
function canonicalizeJsonJcs(value) {
  return serializeJcsNode(value, 0, /* @__PURE__ */ new Set());
}
function serializeCapabilityForFingerprint(nodeId, cap) {
  return canonicalizeJsonJcs({
    nodeId,
    method: cap.id,
    kind: cap.kind,
    description: cap.description,
    exposeToAgent: cap.exposeToAgent === true,
    sideEffects: cap.sideEffects ?? "unknown",
    inputSchema: cap.inputSchema ?? null,
    outputSchema: cap.outputSchema ?? null
  });
}

// ../protocol/dist/physical-safety.js
var ESTOP_EXEMPT_METHODS = /* @__PURE__ */ new Set([
  "arm.estop",
  "arm.status",
  "phone.status",
  "phone.screenshot"
]);
var FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
var MAX_INSPECT_DEPTH = 32;
var MAX_FUTURE_SKEW_MS = 3e4;
var isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var isFiniteNum = (v) => typeof v === "number" && Number.isFinite(v);
var isPromiseLike = (v) => (typeof v === "object" || typeof v === "function") && v !== null && typeof v.then === "function";
var deny = (reason) => ({ kind: "deny", reason });
function formatEstopScopeKey(scope) {
  if (!scope || scope.tenantId === void 0 && scope.nodeId === void 0)
    return "global";
  const tenant = normalizeTenantId(scope.tenantId);
  return scope.nodeId !== void 0 ? `node:${tenant}:${scope.nodeId}` : `tenant:${tenant}`;
}
var makeRuleKey = (tenantId, nodeId, method) => `${normalizeTenantId(tenantId)}\0${nodeId}\0${method}`;
var makeStateKey = (tenantId, nodeId, field) => `${tenantId}\0${nodeId}\0${field}`;
function inspectParamsDeep(value, path, depth, seen) {
  if (depth > MAX_INSPECT_DEPTH)
    return `PHYSICAL_BOUNDS_EXCEEDED: nesting exceeds ${MAX_INSPECT_DEPTH} at ${path}`;
  if (typeof value === "number") {
    return Number.isFinite(value) ? void 0 : `PHYSICAL_BOUNDS_EXCEEDED: non-finite number at ${path}`;
  }
  if (value === null || typeof value !== "object")
    return void 0;
  if (seen.has(value))
    return `PHYSICAL_BOUNDS_EXCEEDED: circular reference at ${path}`;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const err = inspectParamsDeep(value[i], `${path}[${i}]`, depth + 1, seen);
        if (err)
          return err;
      }
      return void 0;
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(key))
        return `PHYSICAL_BOUNDS_EXCEEDED: forbidden key "${key}" at ${path}`;
      const err = inspectParamsDeep(value[key], `${path}.${key}`, depth + 1, seen);
      if (err)
        return err;
    }
    return void 0;
  } finally {
    seen.delete(value);
  }
}
function computeDisplacement(prev, next) {
  if (typeof prev === "number" && typeof next === "number")
    return Math.abs(next - prev);
  if (Array.isArray(prev) && Array.isArray(next) && prev.length === next.length) {
    let maxDiff = 0;
    for (let i = 0; i < prev.length; i += 1) {
      const d = Math.abs(next[i] - prev[i]);
      if (d > maxDiff)
        maxDiff = d;
    }
    return maxDiff;
  }
  return void 0;
}
function scopeFromRecord(rec) {
  if (rec.scopeKey === "global")
    return void 0;
  return rec.nodeId ? { tenantId: rec.tenantId, nodeId: rec.nodeId } : { tenantId: rec.tenantId };
}
function createPhysicalSafetyGuard(config = {}) {
  const now = config.now ?? (() => Date.now());
  let policyVersion = config.initialPolicyVersion ?? 1;
  const ruleMap = /* @__PURE__ */ new Map();
  const latches = /* @__PURE__ */ new Map();
  const rateWindows = /* @__PURE__ */ new Map();
  const stateHistory = /* @__PURE__ */ new Map();
  const lastVelocities = /* @__PURE__ */ new Map();
  const loadRules = (rules) => {
    ruleMap.clear();
    for (const rule of rules)
      ruleMap.set(makeRuleKey(rule.tenantId, rule.nodeId, rule.method), rule);
  };
  loadRules(config.rules ?? []);
  const getLatchedEntry = (scope) => {
    const globalEntry = latches.get("global");
    if (globalEntry)
      return globalEntry;
    if (!scope || scope.tenantId === void 0 && scope.nodeId === void 0)
      return void 0;
    const tenant = normalizeTenantId(scope.tenantId);
    return latches.get(`tenant:${tenant}`) ?? (scope.nodeId !== void 0 ? latches.get(`node:${tenant}:${scope.nodeId}`) : void 0);
  };
  const isEstopLatched = (scope) => getLatchedEntry(scope) !== void 0;
  const triggerEstop = (reason, scope, latchedBy = "system") => {
    const atMs = now();
    latches.set(formatEstopScopeKey(scope), { reason, latchedBy, latchedAtMs: atMs });
    if (config.estopStore) {
      const res = config.estopStore.latch({ scope, reason, latchedBy, nowMs: atMs });
      if (isPromiseLike(res))
        void res.catch(() => {
        });
    }
    config.onEstopTriggered?.({ reason, scope, latchedBy, atMs });
  };
  const resetEstop = (principal, reason, scope) => {
    if (principal.trustTier !== "owner-inproc") {
      throw new Error(`ESTOP_RESET_FORBIDDEN: only owner-inproc principal may reset E-Stop (got "${principal.trustTier}")`);
    }
    if (principal.tenantId !== void 0) {
      const ownerTenant = normalizeTenantId(principal.tenantId);
      if (!scope || scope.tenantId === void 0 && scope.nodeId === void 0) {
        throw new Error("ESTOP_RESET_FORBIDDEN: tenant-scoped owner cannot reset global E-Stop");
      }
      if (normalizeTenantId(scope.tenantId) !== ownerTenant) {
        throw new Error("ESTOP_RESET_FORBIDDEN: cross-tenant E-Stop reset is forbidden");
      }
    }
    const atMs = now();
    latches.delete(formatEstopScopeKey(scope));
    if (config.estopStore) {
      const res = config.estopStore.reset({ scope, resetBy: principal.nodeId, reason, nowMs: atMs });
      if (isPromiseLike(res))
        void res.catch(() => {
        });
    }
    config.onEstopReset?.({ reason, scope, resetBy: principal.nodeId, atMs });
  };
  const syncFromStore = async (tenantId) => {
    if (!config.estopStore)
      return;
    for (const rec of await config.estopStore.listActiveLatches(tenantId)) {
      if (!rec.latched)
        continue;
      latches.set(formatEstopScopeKey(scopeFromRecord(rec)), {
        reason: rec.reason,
        latchedBy: rec.latchedBy,
        latchedAtMs: rec.latchedAtMs
      });
    }
  };
  const recordConfirmedState = (nodeId, state, tenantId = DEFAULT_TENANT_ID, atMs) => {
    const normTenant = normalizeTenantId(tenantId);
    const ts = atMs ?? now();
    for (const [field, value] of Object.entries(state)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        stateHistory.set(makeStateKey(normTenant, nodeId, field), { value, atMs: ts });
      } else if (Array.isArray(value) && value.every(isFiniteNum)) {
        stateHistory.set(makeStateKey(normTenant, nodeId, field), { value: [...value], atMs: ts });
      }
    }
  };
  const getPreviousState = (tenantId, nodeId, field) => {
    const ext = config.getLastState?.(nodeId, field, tenantId);
    const cached = stateHistory.get(makeStateKey(tenantId, nodeId, field));
    return ext !== void 0 ? { value: ext, atMs: cached?.atMs ?? 0 } : cached;
  };
  const evaluateBounds = (rule, tenantId, nodeId, params, recordRateLimit) => {
    const deepErr = inspectParamsDeep(params, "params", 0, /* @__PURE__ */ new Set());
    if (deepErr)
      return deny(deepErr);
    if (params !== void 0 && !isPlainObject(params))
      return deny("PHYSICAL_BOUNDS_EXCEEDED: params must be an object");
    const obj = isPlainObject(params) ? params : {};
    const nowMs = now();
    if (rule.commandTtlMs !== void 0 && Object.prototype.hasOwnProperty.call(obj, "issuedAtMs") && obj.issuedAtMs !== void 0) {
      if (!isFiniteNum(obj.issuedAtMs))
        return deny("PHYSICAL_BOUNDS_EXCEEDED: issuedAtMs must be a finite number");
      const ageMs = nowMs - obj.issuedAtMs;
      if (ageMs > rule.commandTtlMs) {
        return deny(`PHYSICAL_COMMAND_EXPIRED: command age ${Math.round(ageMs)}ms exceeds TTL ${rule.commandTtlMs}ms`);
      }
      if (obj.issuedAtMs - nowMs > Math.max(rule.commandTtlMs, MAX_FUTURE_SKEW_MS)) {
        return deny("PHYSICAL_COMMAND_EXPIRED: issuedAtMs is too far in the future");
      }
    }
    for (const field of rule.requiredFields ?? []) {
      if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === void 0 || obj[field] === null) {
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: missing required field "${field}"`);
      }
    }
    for (const [field, [min, max]] of Object.entries(rule.numericRanges ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === void 0)
        continue;
      const val = obj[field];
      if (!isFiniteNum(val))
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}" must be a finite number`);
      if (val < min || val > max)
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}"=${val} outside [${min}, ${max}]`);
    }
    for (const [field, ranges] of Object.entries(rule.arrayElementRanges ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === void 0)
        continue;
      const val = obj[field];
      if (!Array.isArray(val) || val.length !== ranges.length) {
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}" must be a numeric array of length ${ranges.length}`);
      }
      for (let i = 0; i < ranges.length; i += 1) {
        const elem = val[i];
        const [min, max] = ranges[i];
        if (!isFiniteNum(elem))
          return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}[${i}]" must be a finite number`);
        if (elem < min || elem > max)
          return deny(`PHYSICAL_BOUNDS_EXCEEDED: "${field}[${i}]"=${elem} outside [${min}, ${max}]`);
      }
    }
    let maxDisp = 0;
    let latestPrevAtMs = 0;
    if (rule.workspaceEnvelope) {
      const coordSrc = isPlainObject(obj.pose) ? obj.pose : isPlainObject(obj.position) ? obj.position : obj;
      const coords = { x: 0, y: 0, z: 0 };
      for (const axis of ["x", "y", "z"]) {
        const val = coordSrc[axis];
        if (!isFiniteNum(val))
          return deny(`PHYSICAL_BOUNDS_EXCEEDED: workspace "${axis}" must be a finite number`);
        const [min, max] = rule.workspaceEnvelope[axis];
        if (val < min || val > max)
          return deny(`PHYSICAL_BOUNDS_EXCEEDED: workspace "${axis}"=${val} outside [${min}, ${max}]`);
        coords[axis] = val;
      }
      const [px, py, pz] = ["x", "y", "z"].map((a) => getPreviousState(tenantId, nodeId, a));
      if (px && typeof px.value === "number" && py && typeof py.value === "number" && pz && typeof pz.value === "number") {
        maxDisp = Math.hypot(coords.x - px.value, coords.y - py.value, coords.z - pz.value);
        latestPrevAtMs = Math.max(latestPrevAtMs, px.atMs, py.atMs, pz.atMs);
      }
    }
    for (const [field, maxDelta] of Object.entries(rule.maxDeltaPerCall ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === void 0)
        continue;
      const prev = getPreviousState(tenantId, nodeId, field);
      if (!prev)
        continue;
      const nextVal = obj[field];
      if (typeof nextVal !== "number" && !Array.isArray(nextVal)) {
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: invalid delta target "${field}"`);
      }
      const delta = computeDisplacement(prev.value, nextVal);
      if (delta === void 0)
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: incompatible shape for "${field}"`);
      if (delta > maxDelta)
        return deny(`PHYSICAL_BOUNDS_EXCEEDED: delta for "${field}" (${delta.toFixed(3)}) exceeds ${maxDelta}`);
      if (delta > maxDisp)
        maxDisp = delta;
      if (prev.atMs > latestPrevAtMs)
        latestPrevAtMs = prev.atMs;
    }
    if (rule.maxVelocityPerSec !== void 0) {
      for (const k of ["velocityPerSec", "velocity", "maxVelocityPerSec"]) {
        if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== void 0) {
          const v = obj[k];
          if (!isFiniteNum(v) || v < 0 || v > rule.maxVelocityPerSec) {
            return deny(`PHYSICAL_BOUNDS_EXCEEDED: ${k}=${String(v)} exceeds maxVelocityPerSec (${rule.maxVelocityPerSec})`);
          }
        }
      }
    }
    if (rule.maxAccelPerSec2 !== void 0) {
      for (const k of ["accelPerSec2", "acceleration", "accel"]) {
        if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== void 0) {
          const a = obj[k];
          if (!isFiniteNum(a) || a < 0 || a > rule.maxAccelPerSec2) {
            return deny(`PHYSICAL_BOUNDS_EXCEEDED: ${k}=${String(a)} exceeds maxAccelPerSec2 (${rule.maxAccelPerSec2})`);
          }
        }
      }
    }
    if (rule.maxVelocityPerSec !== void 0 || rule.maxAccelPerSec2 !== void 0) {
      let dtSec;
      if (Object.prototype.hasOwnProperty.call(obj, "durationMs") && obj.durationMs !== void 0) {
        if (!isFiniteNum(obj.durationMs) || obj.durationMs <= 0) {
          return deny("PHYSICAL_BOUNDS_EXCEEDED: durationMs must be a positive finite number");
        }
        dtSec = obj.durationMs / 1e3;
      } else if (latestPrevAtMs > 0) {
        if (nowMs <= latestPrevAtMs) {
          if (maxDisp > 0) {
            return deny("PHYSICAL_BOUNDS_EXCEEDED: zero or non-positive elapsed time for non-zero displacement");
          }
        } else {
          dtSec = (nowMs - latestPrevAtMs) / 1e3;
        }
      }
      if (maxDisp > 0 && dtSec !== void 0 && dtSec > 0) {
        const impliedVel = maxDisp / dtSec;
        if (rule.maxVelocityPerSec !== void 0 && impliedVel > rule.maxVelocityPerSec) {
          return deny(`PHYSICAL_BOUNDS_EXCEEDED: implied velocity ${impliedVel.toFixed(2)}/s exceeds maxVelocityPerSec (${rule.maxVelocityPerSec})`);
        }
        const velKey = makeRuleKey(tenantId, nodeId, rule.method);
        const impliedAccel = Math.abs(impliedVel - (lastVelocities.get(velKey) ?? 0)) / dtSec;
        if (rule.maxAccelPerSec2 !== void 0 && impliedAccel > rule.maxAccelPerSec2) {
          return deny(`PHYSICAL_BOUNDS_EXCEEDED: implied acceleration ${impliedAccel.toFixed(2)}/s^2 exceeds maxAccelPerSec2 (${rule.maxAccelPerSec2})`);
        }
        if (recordRateLimit)
          lastVelocities.set(velKey, impliedVel);
      }
    }
    if (rule.rateLimit) {
      const { maxCalls, windowMs } = rule.rateLimit;
      const rKey = makeRuleKey(tenantId, nodeId, rule.method);
      const windowArr = rateWindows.get(rKey) ?? [];
      const cutoff = nowMs - windowMs;
      while (windowArr.length > 0 && windowArr[0] <= cutoff)
        windowArr.shift();
      if (windowArr.length >= maxCalls) {
        rateWindows.set(rKey, windowArr);
        return deny(`PHYSICAL_RATE_LIMITED: exceeded ${maxCalls} calls per ${windowMs}ms for ${nodeId}.${rule.method}`);
      }
      if (recordRateLimit) {
        windowArr.push(nowMs);
        rateWindows.set(rKey, windowArr);
      }
    }
    return { kind: "abstain" };
  };
  const resolveContext = (req) => {
    const method = req.capability?.id ?? (req.action.startsWith("rpc:") ? req.action.slice(4) : req.action);
    const sideEffects = req.sideEffects ?? req.capability?.sideEffects ?? "unknown";
    const tenantId = normalizeTenantId(req.targetTenantId ?? req.principal.tenantId);
    const nodeId = req.targetNodeId ?? "";
    const rule = nodeId ? ruleMap.get(makeRuleKey(tenantId, nodeId, method)) : void 0;
    return { method, sideEffects, tenantId, nodeId, rule };
  };
  const evaluateSync = (req, opts) => {
    if (req.phase !== "post-lookup")
      return { kind: "abstain" };
    const { method, sideEffects, tenantId, nodeId, rule } = resolveContext(req);
    if (ESTOP_EXEMPT_METHODS.has(method))
      return { kind: "abstain" };
    if (!req.action.startsWith("rpc:") && sideEffects !== "physical")
      return { kind: "abstain" };
    if ((sideEffects === "none" || sideEffects === "read" || sideEffects === "write") && !rule)
      return { kind: "abstain" };
    const latched = getLatchedEntry({ tenantId, nodeId: nodeId || void 0 });
    if (latched)
      return deny(`ESTOP_LATCHED: ${latched.reason}`);
    if (!rule) {
      return sideEffects === "physical" || sideEffects === "unknown" ? deny(`PHYSICAL_RULE_UNCONFIGURED: no physical safety rule configured for ${nodeId || "unknown"}.${method}`) : { kind: "abstain" };
    }
    return evaluateBounds(rule, tenantId, nodeId, req.params, opts?.recordRateLimit !== false);
  };
  const guard = async (req) => {
    if (req.phase !== "post-lookup")
      return { kind: "abstain" };
    const { method, sideEffects, tenantId, nodeId, rule } = resolveContext(req);
    if (ESTOP_EXEMPT_METHODS.has(method))
      return { kind: "abstain" };
    if (!req.action.startsWith("rpc:") && sideEffects !== "physical")
      return { kind: "abstain" };
    if ((sideEffects === "none" || sideEffects === "read" || sideEffects === "write") && !rule)
      return { kind: "abstain" };
    if (config.estopStore) {
      try {
        for (const sc of [void 0, { tenantId }, ...nodeId ? [{ tenantId, nodeId }] : []]) {
          if (await config.estopStore.isLatched(sc))
            return deny("ESTOP_LATCHED: persisted E-Stop is active");
        }
      } catch {
        return deny("ESTOP_LATCHED: durable E-Stop store unavailable (fail-closed)");
      }
    }
    return evaluateSync(req, { recordRateLimit: true });
  };
  guard.phase = "post-lookup";
  return {
    guard,
    get policyVersion() {
      return policyVersion;
    },
    triggerEstop,
    resetEstop,
    isEstopLatched,
    syncFromStore,
    recordConfirmedState,
    setRules(rules) {
      loadRules(rules);
      policyVersion += 1;
    },
    evaluateSync
  };
}

// src/bus.ts
import { randomUUID } from "node:crypto";

// src/tenant-scope.ts
var KEY_SEP2 = "\0";
function makeScopedNodeKey(tenantId, nodeId) {
  return `${normalizeTenantId(tenantId)}${KEY_SEP2}${nodeId}`;
}
function makeScopedStateKey(tenantId, nodeId, key) {
  return `${normalizeTenantId(tenantId)}${KEY_SEP2}${nodeId}${KEY_SEP2}${key}`;
}
function makeScopedChannelKey(tenantId, channelId) {
  return `${normalizeTenantId(tenantId)}${KEY_SEP2}${channelId}`;
}
function isNodeIdAllowedForPeer(nodeId, allowedNodeIds) {
  if (allowedNodeIds === void 0) return true;
  return allowedNodeIds.includes(nodeId);
}

// src/bus-state-events.ts
var DEFAULT_MAX_EVENTS_PER_CHANNEL = 2048;
var DEFAULT_MAX_IDEMPOTENCY_KEYS = 4096;
var DEFAULT_MAX_EVENT_RESUME_BATCH = 200;
var DEFAULT_MAX_STATE_ENTRIES = 4096;
var DEFAULT_MAX_CHANNELS = 2048;
function cloneReadonlyCapability(cap) {
  const cloned = structuredClone(cap);
  if (cloned.inputSchema) Object.freeze(cloned.inputSchema);
  if (cloned.outputSchema) Object.freeze(cloned.outputSchema);
  return Object.freeze(cloned);
}
function cloneReadonlyManifest(manifest) {
  const cloned = structuredClone(manifest);
  cloned.provides = cloned.provides.map((c) => cloneReadonlyCapability(c));
  Object.freeze(cloned.provides);
  if (cloned.requires) Object.freeze(cloned.requires);
  if (cloned.optionalRequires) Object.freeze(cloned.optionalRequires);
  if (cloned.metadata) Object.freeze(cloned.metadata);
  return Object.freeze(cloned);
}
function indexManifestCapabilities(manifest) {
  const commandCaps = /* @__PURE__ */ new Map();
  const stateCaps = /* @__PURE__ */ new Map();
  const eventCaps = /* @__PURE__ */ new Map();
  const streamCaps = /* @__PURE__ */ new Map();
  for (const cap of manifest.provides) {
    if (cap.kind === "command") commandCaps.set(cap.id, cap);
    else if (cap.kind === "state") stateCaps.set(cap.id, cap);
    else if (cap.kind === "event") eventCaps.set(cap.id, cap);
    else if (cap.kind === "stream") streamCaps.set(cap.id, cap);
  }
  return { commandCaps, stateCaps, eventCaps, streamCaps };
}
var BusStateEventStore = class {
  maxEventsPerChannel;
  maxIdempotencyKeys;
  maxEventResumeBatch;
  maxStateEntries;
  maxChannels;
  states = /* @__PURE__ */ new Map();
  channelLogs = /* @__PURE__ */ new Map();
  channelNextSeq = /* @__PURE__ */ new Map();
  channelIdempotency = /* @__PURE__ */ new Map();
  stateListeners = /* @__PURE__ */ new Set();
  eventListeners = /* @__PURE__ */ new Set();
  constructor(options = {}) {
    this.maxEventsPerChannel = options.maxEventsPerChannel ?? DEFAULT_MAX_EVENTS_PER_CHANNEL;
    this.maxIdempotencyKeys = options.maxIdempotencyKeys ?? DEFAULT_MAX_IDEMPOTENCY_KEYS;
    this.maxEventResumeBatch = options.maxEventResumeBatch ?? DEFAULT_MAX_EVENT_RESUME_BATCH;
    this.maxStateEntries = options.maxStateEntries ?? DEFAULT_MAX_STATE_ENTRIES;
    this.maxChannels = Math.max(1, options.maxChannels ?? DEFAULT_MAX_CHANNELS);
  }
  onState(listener, filter) {
    const entry = {
      fn: listener,
      tenantId: filter?.tenantId !== void 0 ? normalizeTenantId(filter.tenantId) : void 0
    };
    this.stateListeners.add(entry);
    return () => this.stateListeners.delete(entry);
  }
  onEvent(listener, filter) {
    const entry = {
      fn: listener,
      tenantId: filter?.tenantId !== void 0 ? normalizeTenantId(filter.tenantId) : void 0
    };
    this.eventListeners.add(entry);
    return () => this.eventListeners.delete(entry);
  }
  evictOldestChannelIfNeeded(channelKey) {
    if (this.channelNextSeq.has(channelKey)) return;
    while (this.channelNextSeq.size >= this.maxChannels || this.channelLogs.size >= this.maxChannels || this.channelIdempotency.size >= this.maxChannels) {
      const oldestKey = this.channelNextSeq.keys().next().value ?? this.channelLogs.keys().next().value ?? this.channelIdempotency.keys().next().value;
      if (oldestKey === void 0) break;
      this.channelNextSeq.delete(oldestKey);
      this.channelLogs.delete(oldestKey);
      this.channelIdempotency.delete(oldestKey);
    }
  }
  getState(nodeId, key, tenantId = DEFAULT_TENANT_ID) {
    return this.states.get(makeScopedStateKey(tenantId, nodeId, key));
  }
  setState(record) {
    const subKey = makeScopedStateKey(record.tenantId, record.nodeId, record.key);
    if (this.states.has(subKey)) {
      this.states.delete(subKey);
    } else if (this.states.size >= this.maxStateEntries) {
      const oldestKey = this.states.keys().next().value;
      if (oldestKey !== void 0) this.states.delete(oldestKey);
    }
    this.states.set(subKey, record);
    for (const listener of this.stateListeners) {
      if (listener.tenantId !== void 0 && listener.tenantId !== record.tenantId) continue;
      try {
        listener.fn(record);
      } catch {
      }
    }
  }
  publishEvent(tenantId, env) {
    const channelKey = makeScopedChannelKey(tenantId, env.channelId);
    let seen = this.channelIdempotency.get(channelKey);
    if (seen?.has(env.idempotencyKey)) {
      return { duplicate: true, seq: env.seq };
    }
    this.evictOldestChannelIfNeeded(channelKey);
    if (!seen) {
      seen = /* @__PURE__ */ new Set();
    } else {
      this.channelIdempotency.delete(channelKey);
    }
    this.channelIdempotency.set(channelKey, seen);
    if (seen.size >= this.maxIdempotencyKeys) {
      const oldestKey = seen.values().next().value;
      if (oldestKey !== void 0) seen.delete(oldestKey);
    }
    seen.add(env.idempotencyKey);
    const assignedSeq = (this.channelNextSeq.get(channelKey) ?? 0) + 1;
    this.channelNextSeq.delete(channelKey);
    this.channelNextSeq.set(channelKey, assignedSeq);
    const stored = { ...env, seq: assignedSeq };
    let log = this.channelLogs.get(channelKey);
    if (!log) {
      log = [];
    } else {
      this.channelLogs.delete(channelKey);
    }
    this.channelLogs.set(channelKey, log);
    log.push(stored);
    if (log.length > this.maxEventsPerChannel) log.shift();
    for (const listener of this.eventListeners) {
      if (listener.tenantId !== void 0 && listener.tenantId !== tenantId) continue;
      try {
        listener.fn(stored);
      } catch {
      }
    }
    return { duplicate: false, seq: assignedSeq, stored };
  }
  getChannelEvents(channelId, afterSeq = 0, tenantId = DEFAULT_TENANT_ID, limit) {
    const log = this.channelLogs.get(makeScopedChannelKey(tenantId, channelId));
    if (!log || log.length === 0) return [];
    const baseSeq = log[0].seq;
    const startIdx = afterSeq < baseSeq ? 0 : Math.floor(afterSeq - baseSeq + 1);
    if (startIdx >= log.length) return [];
    if (limit !== void 0) {
      const capped = Math.max(0, Math.min(limit, this.maxEventsPerChannel));
      return log.slice(startIdx, startIdx + capped);
    }
    return log.slice(startIdx);
  }
  getResumeBatch(channelId, afterSeq, tenantId = DEFAULT_TENANT_ID) {
    return this.getChannelEvents(channelId, afterSeq, tenantId, this.maxEventResumeBatch);
  }
  async handleChannelFrame(entry, frame, deps) {
    const transport = entry.transport;
    if (!transport) return false;
    switch (frame.type) {
      case "state:sub": {
        const auth = await deps.checkPreAuth(
          entry.principal,
          `state:${frame.key}`,
          frame.nodeId,
          void 0,
          entry.tenantId
        );
        if (!auth.ok) return true;
        const subKey = makeScopedStateKey(entry.tenantId, frame.nodeId, frame.key);
        entry.subscriptions.add(subKey);
        const existing = this.getState(frame.nodeId, frame.key, entry.tenantId);
        if (existing) {
          await transport.send(
            {
              type: "state:snapshot",
              nodeId: existing.nodeId,
              key: existing.key,
              version: existing.version,
              data: existing.data
            },
            { priority: "control" }
          );
        }
        return true;
      }
      case "state:unsub": {
        entry.subscriptions.delete(makeScopedStateKey(entry.tenantId, frame.nodeId, frame.key));
        return true;
      }
      case "state:snapshot":
      case "state:patch": {
        if (frame.nodeId !== entry.manifest.nodeId) return true;
        const cap = entry.stateCaps.get(frame.key);
        if (!cap) return true;
        const preOk = await deps.checkPreGuardsOnly(
          entry.principal,
          `state:${frame.key}`,
          entry.manifest.nodeId,
          entry.tenantId,
          frame.data
        );
        if (!preOk) return true;
        const post = await deps.checkPostGuards(
          entry.principal,
          `state:${frame.key}`,
          entry.manifest.nodeId,
          entry.tenantId,
          cap,
          frame.data
        );
        if (!post.ok) return true;
        const subKey = makeScopedStateKey(entry.tenantId, frame.nodeId, frame.key);
        this.setState({
          tenantId: entry.tenantId,
          nodeId: frame.nodeId,
          key: frame.key,
          version: frame.version,
          data: frame.data,
          updatedAt: Date.now()
        });
        for (const subscriber of deps.nodes.values()) {
          if (subscriber !== entry && subscriber.tenantId === entry.tenantId && subscriber.transport && subscriber.subscriptions.has(subKey)) {
            await subscriber.transport.send(frame, { priority: "control" }).catch(() => {
            });
          }
        }
        return true;
      }
      case "event:pub": {
        const env = frame.envelope;
        if (env.sourceNodeId !== entry.manifest.nodeId) return true;
        const cap = entry.eventCaps.get(env.topic) ?? entry.eventCaps.get(env.channelId);
        if (!cap) return true;
        const preAuth = await deps.checkPreAuth(
          entry.principal,
          `event:${env.topic}`,
          entry.manifest.nodeId,
          env.payload,
          entry.tenantId
        );
        if (!preAuth.ok) return true;
        const postAuth = await deps.checkPostGuards(
          entry.principal,
          `event:${env.topic}`,
          entry.manifest.nodeId,
          entry.tenantId,
          cap,
          env.payload
        );
        if (!postAuth.ok) return true;
        const published = this.publishEvent(entry.tenantId, env);
        await transport.send(
          {
            type: "event:ack",
            channelId: env.channelId,
            seq: published.seq,
            duplicate: published.duplicate
          },
          { priority: "control" }
        );
        return true;
      }
      case "event:resume": {
        const auth = await deps.checkPreAuth(
          entry.principal,
          `event:${frame.channelId}`,
          void 0,
          void 0,
          entry.tenantId
        );
        if (!auth.ok) return true;
        const events = this.getResumeBatch(frame.channelId, frame.afterSeq, entry.tenantId);
        for (const env of events) {
          await transport.send({ type: "event:pub", envelope: env }, { priority: "control" });
        }
        return true;
      }
      default:
        return false;
    }
  }
};

// src/bus-handshake.ts
async function rejectHelloFrame(transport, code, message) {
  try {
    await transport.send(
      {
        type: "hello:ack",
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        error: { code, message }
      },
      { priority: "control" }
    );
  } catch {
  } finally {
    await transport.close().catch(() => {
    });
  }
}
function attachTransportWithHandshake(transport, options, host) {
  const timeoutMs = options.handshakeTimeoutMs ?? 1e4;
  const tenantId = normalizeTenantId(options.tenantId);
  return new Promise((resolve4, reject) => {
    let settled = false;
    let attachedEntry;
    let attachedNodeKey = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubFrame();
      unsubClose();
      void transport.close().catch(() => {
      });
      reject(new Error("Handshake timed out waiting for hello frame"));
    }, timeoutMs);
    const unsubClose = transport.onClose((reason) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        unsubFrame();
        reject(new Error(`Transport closed before handshake: ${reason ?? "unknown"}`));
        return;
      }
      if (attachedEntry) {
        const closedEntry = attachedEntry;
        attachedEntry = void 0;
        unsubFrame();
        unsubClose();
        host.removeAttachedNode(attachedNodeKey, closedEntry, reason);
      }
    });
    const failHello = (code, message, errMsg) => {
      settled = true;
      clearTimeout(timer);
      void rejectHelloFrame(transport, code, message);
      reject(new Error(errMsg));
    };
    const unsubFrame = transport.onFrame((frame) => {
      if (!settled) {
        if (frame.type !== "hello") {
          failHello("PROTOCOL_ERROR", "First frame must be hello", "First frame must be hello");
          return;
        }
        const check = validateNodeManifest(frame.manifest);
        if (!check.ok || !check.value) {
          const msg = check.error ?? "Invalid manifest";
          failHello("INVALID_MANIFEST", msg, msg);
          return;
        }
        const manifest = structuredClone(check.value);
        if (manifest.trustTier !== options.expectedTrustTier) {
          failHello(
            "TRUST_TIER_FORBIDDEN",
            `Transport "${transport.kind}" requires trustTier="${options.expectedTrustTier}", got "${manifest.trustTier}"`,
            `TRUST_TIER_FORBIDDEN: ${manifest.trustTier}`
          );
          return;
        }
        if (!isNodeIdAllowedForPeer(manifest.nodeId, options.allowedNodeIds)) {
          failHello(
            "NODE_ID_FORBIDDEN",
            `Node "${manifest.nodeId}" is not allowed for this peer`,
            `NODE_ID_FORBIDDEN: ${manifest.nodeId}`
          );
          return;
        }
        const nodeKey = makeScopedNodeKey(tenantId, manifest.nodeId);
        if (host.hasNode(nodeKey)) {
          failHello(
            "DUPLICATE_NODE_ID",
            `Node "${manifest.nodeId}" is already connected`,
            `DUPLICATE_NODE_ID: ${manifest.nodeId}`
          );
          return;
        }
        settled = true;
        clearTimeout(timer);
        attachedNodeKey = nodeKey;
        attachedEntry = {
          tenantId,
          manifest,
          principal: {
            nodeId: manifest.nodeId,
            trustTier: manifest.trustTier,
            tenantId,
            peerEndpointId: options.peerEndpointId
          },
          transport,
          ...indexManifestCapabilities(manifest),
          connectedAt: Date.now(),
          unsubFrame,
          unsubClose,
          subscriptions: /* @__PURE__ */ new Set()
        };
        host.registerAttachedNode(nodeKey, attachedEntry);
        void transport.send(
          {
            type: "hello:ack",
            ok: true,
            protocolVersion: PROTOCOL_VERSION,
            grantedCapabilities: manifest.provides.map((c) => c.id)
          },
          { priority: "control" }
        ).then(() => resolve4(cloneReadonlyManifest(manifest))).catch((err) => {
          const failedEntry = attachedEntry;
          attachedEntry = void 0;
          unsubFrame();
          unsubClose();
          if (failedEntry) {
            host.removeAttachedNode(nodeKey, failedEntry, "hello-ack-failed");
          }
          void transport.close().catch(() => {
          });
          reject(err instanceof Error ? err : new Error(String(err)));
        });
        return;
      }
      if (attachedEntry) {
        void host.handleNodeFrame(attachedEntry, frame).catch(() => {
        });
      }
    });
  });
}

// src/bus-stream-router.ts
var DEFAULT_STREAM_BACKPRESSURE_POLICY = Object.freeze({
  maxBufferedFrames: 8,
  dropStrategy: "drop-oldest",
  wsHighWaterBytes: 65536
});
var DEFAULT_MAX_TRACKED_STREAMS = 4096;
var KEY_SEP3 = "\0";
function makeStreamSourceKey(tenantId, sourceNodeId, streamId) {
  return `${tenantId}${KEY_SEP3}${sourceNodeId}${KEY_SEP3}${streamId}`;
}
function makeSeqKey(tenantId, sourceNodeId, channelId, streamId) {
  return `${tenantId}${KEY_SEP3}${sourceNodeId}${KEY_SEP3}${channelId}${KEY_SEP3}${streamId}`;
}
function readTransportBufferedBytes(transport) {
  const candidate = transport;
  if (typeof candidate.getBufferedBytes === "function") {
    const n = candidate.getBufferedBytes();
    return typeof n === "number" && Number.isFinite(n) ? n : 0;
  }
  if (typeof candidate.bufferedAmount === "number" && Number.isFinite(candidate.bufferedAmount)) {
    return candidate.bufferedAmount;
  }
  return 0;
}
var BusStreamRouter = class {
  policy;
  now;
  highWaterRetryMs;
  maxTrackedStreams;
  streamListeners = /* @__PURE__ */ new Set();
  lastSeqByStream = /* @__PURE__ */ new Map();
  subsBySource = /* @__PURE__ */ new Map();
  forwardedFrames = 0;
  droppedFrames = 0;
  staleDroppedFrames = 0;
  downsampledFrames = 0;
  highWaterDrops = 0;
  constructor(options = {}) {
    this.policy = {
      maxBufferedFrames: Math.max(1, options.maxBufferedFrames ?? DEFAULT_STREAM_BACKPRESSURE_POLICY.maxBufferedFrames),
      dropStrategy: "drop-oldest",
      maxFramesPerSec: options.maxFramesPerSec,
      wsHighWaterBytes: Math.max(1024, options.wsHighWaterBytes ?? DEFAULT_STREAM_BACKPRESSURE_POLICY.wsHighWaterBytes)
    };
    this.now = options.now ?? (() => Date.now());
    this.highWaterRetryMs = Math.max(1, options.highWaterRetryMs ?? 10);
    this.maxTrackedStreams = Math.max(1, options.maxTrackedStreams ?? DEFAULT_MAX_TRACKED_STREAMS);
  }
  onStream(listener, filter) {
    const entry = {
      fn: listener,
      tenantId: filter?.tenantId !== void 0 ? normalizeTenantId(filter.tenantId) : void 0
    };
    this.streamListeners.add(entry);
    return () => this.streamListeners.delete(entry);
  }
  getMetrics() {
    let activeSubscriptions = 0;
    for (const subs of this.subsBySource.values()) {
      activeSubscriptions += subs.size;
    }
    return {
      forwardedFrames: this.forwardedFrames,
      droppedFrames: this.droppedFrames,
      staleDroppedFrames: this.staleDroppedFrames,
      downsampledFrames: this.downsampledFrames,
      highWaterDrops: this.highWaterDrops,
      activeSubscriptions
    };
  }
  async handleStreamControl(entry, frame, deps) {
    if (!frame.targetNodeId) {
      return false;
    }
    const preAuth = await deps.checkPreAuth(
      entry.principal,
      `stream:${frame.streamId}`,
      frame.targetNodeId,
      void 0,
      entry.tenantId
    );
    if (!preAuth.ok) return false;
    const target = deps.nodes.get(makeScopedNodeKey(entry.tenantId, frame.targetNodeId));
    if (!target) return false;
    const cap = target.streamCaps.get(frame.streamId);
    if (!cap) return false;
    const postAuth = await deps.checkPostGuards(
      entry.principal,
      `stream:${frame.streamId}`,
      frame.targetNodeId,
      entry.tenantId,
      cap
    );
    if (!postAuth.ok) return false;
    const sourceKey = makeStreamSourceKey(entry.tenantId, frame.targetNodeId, frame.streamId);
    const subscriberId = entry.manifest.nodeId;
    if (frame.action === "open" && entry.transport) {
      let subs = this.subsBySource.get(sourceKey);
      if (!subs) {
        subs = /* @__PURE__ */ new Map();
        this.subsBySource.set(sourceKey, subs);
      }
      const effectiveHz = this.resolveEffectiveMaxHz(frame.maxHz);
      const minIntervalMs = effectiveHz !== void 0 ? 1e3 / effectiveHz : 0;
      const existing = subs.get(subscriberId);
      if (existing) {
        existing.paused = false;
        existing.minIntervalMs = minIntervalMs;
        existing.transport = entry.transport;
      } else {
        subs.set(subscriberId, {
          key: `${sourceKey}${KEY_SEP3}${subscriberId}`,
          tenantId: entry.tenantId,
          sourceNodeId: frame.targetNodeId,
          streamId: frame.streamId,
          subscriberNodeId: subscriberId,
          transport: entry.transport,
          paused: false,
          minIntervalMs,
          lastAcceptedMs: -Infinity,
          queue: [],
          draining: false,
          closed: false
        });
      }
    } else if (frame.action === "pause") {
      const sub = this.subsBySource.get(sourceKey)?.get(subscriberId);
      if (sub) {
        sub.paused = true;
        sub.queue.length = 0;
        this.clearRetryTimer(sub);
      }
    } else if (frame.action === "resume") {
      const sub = this.subsBySource.get(sourceKey)?.get(subscriberId);
      if (sub) {
        sub.paused = false;
      }
    } else if (frame.action === "close") {
      const subs = this.subsBySource.get(sourceKey);
      const sub = subs?.get(subscriberId);
      if (sub) {
        this.closeSession(sub);
        subs?.delete(subscriberId);
        if (subs && subs.size === 0) this.subsBySource.delete(sourceKey);
      }
    }
    if (target.transport) {
      await target.transport.send(frame, { priority: "control" }).catch(() => {
      });
    }
    return true;
  }
  async handleStreamData(entry, frame, deps) {
    const cap = entry.streamCaps.get(frame.streamId);
    if (!cap) return false;
    const preOk = await deps.checkPreGuardsOnly(
      entry.principal,
      `stream:${frame.streamId}`,
      entry.manifest.nodeId,
      entry.tenantId
    );
    if (!preOk) return false;
    const post = await deps.checkPostGuards(
      entry.principal,
      `stream:${frame.streamId}`,
      entry.manifest.nodeId,
      entry.tenantId,
      cap
    );
    if (!post.ok) return false;
    const seqKey = makeSeqKey(entry.tenantId, entry.manifest.nodeId, frame.channelId, frame.streamId);
    const lastSeq = this.lastSeqByStream.get(seqKey);
    if (lastSeq !== void 0 && frame.seq <= lastSeq) {
      this.staleDroppedFrames += 1;
      return false;
    }
    if (lastSeq !== void 0) {
      this.lastSeqByStream.delete(seqKey);
    } else if (this.lastSeqByStream.size >= this.maxTrackedStreams) {
      const oldestKey = this.lastSeqByStream.keys().next().value;
      if (oldestKey !== void 0) this.lastSeqByStream.delete(oldestKey);
    }
    this.lastSeqByStream.set(seqKey, frame.seq);
    for (const listener of this.streamListeners) {
      if (listener.tenantId !== void 0 && listener.tenantId !== entry.tenantId) continue;
      try {
        listener.fn(frame, entry.manifest.nodeId);
      } catch {
      }
    }
    const sourceKey = makeStreamSourceKey(entry.tenantId, entry.manifest.nodeId, frame.streamId);
    const subs = this.subsBySource.get(sourceKey);
    if (!subs || subs.size === 0) return true;
    const nowMs = this.now();
    for (const sub of subs.values()) {
      if (sub.closed || sub.paused) continue;
      if (sub.minIntervalMs > 0 && nowMs - sub.lastAcceptedMs < sub.minIntervalMs) {
        this.downsampledFrames += 1;
        continue;
      }
      sub.lastAcceptedMs = nowMs;
      if (sub.queue.length >= this.policy.maxBufferedFrames) {
        sub.queue.shift();
        this.droppedFrames += 1;
      }
      sub.queue.push(frame);
      this.drainSubscriber(sub);
    }
    return true;
  }
  removeNode(tenantId, nodeId) {
    const normTenant = normalizeTenantId(tenantId);
    const seqPrefix = `${normTenant}${KEY_SEP3}${nodeId}${KEY_SEP3}`;
    for (const key of Array.from(this.lastSeqByStream.keys())) {
      if (key.startsWith(seqPrefix)) this.lastSeqByStream.delete(key);
    }
    const sourcePrefix = `${normTenant}${KEY_SEP3}${nodeId}${KEY_SEP3}`;
    for (const [sourceKey, subs] of Array.from(this.subsBySource.entries())) {
      if (sourceKey.startsWith(sourcePrefix)) {
        for (const sub of subs.values()) this.closeSession(sub);
        this.subsBySource.delete(sourceKey);
        continue;
      }
      const asSub = subs.get(nodeId);
      if (asSub && asSub.tenantId === normTenant) {
        this.closeSession(asSub);
        subs.delete(nodeId);
        if (subs.size === 0) this.subsBySource.delete(sourceKey);
      }
    }
  }
  dispose() {
    for (const subs of this.subsBySource.values()) {
      for (const sub of subs.values()) this.closeSession(sub);
    }
    this.subsBySource.clear();
    this.lastSeqByStream.clear();
    this.streamListeners.clear();
  }
  resolveEffectiveMaxHz(requestedHz) {
    const capHz = this.policy.maxFramesPerSec;
    if (requestedHz !== void 0 && capHz !== void 0) {
      return Math.min(requestedHz, capHz);
    }
    return requestedHz ?? capHz;
  }
  clearRetryTimer(sub) {
    if (sub.retryTimer !== void 0) {
      clearTimeout(sub.retryTimer);
      sub.retryTimer = void 0;
    }
  }
  closeSession(sub) {
    sub.closed = true;
    sub.queue.length = 0;
    this.clearRetryTimer(sub);
  }
  drainSubscriber(sub) {
    if (sub.draining || sub.closed || sub.paused || sub.queue.length === 0) return;
    const bufferedBytes = readTransportBufferedBytes(sub.transport);
    if (bufferedBytes > this.policy.wsHighWaterBytes) {
      this.highWaterDrops += 1;
      if (sub.retryTimer === void 0) {
        sub.retryTimer = setTimeout(() => {
          sub.retryTimer = void 0;
          this.drainSubscriber(sub);
        }, this.highWaterRetryMs);
        sub.retryTimer.unref?.();
      }
      return;
    }
    const nextFrame = sub.queue.shift();
    if (!nextFrame) return;
    sub.draining = true;
    void sub.transport.send(nextFrame, { priority: "telemetry" }).then(() => {
      this.forwardedFrames += 1;
    }).catch(() => {
    }).finally(() => {
      sub.draining = false;
      if (!sub.closed && !sub.paused && sub.queue.length > 0) {
        this.drainSubscriber(sub);
      }
    });
  }
};

// src/bus-watchdog.ts
var DEFAULT_NORMAL_PING_INTERVAL_MS = 1e4;
var DEFAULT_NORMAL_EVICT_TIMEOUT_MS = 25e3;
var DEFAULT_PHYSICAL_WATCHDOG_TIMEOUT_MS = 450;
var MAX_PHYSICAL_WATCHDOG_TIMEOUT_MS = 500;
var BusLivenessMonitor = class {
  normalPingIntervalMs;
  normalEvictTimeoutMs;
  physicalWatchdogTimeoutMs;
  now;
  callbacks;
  tracked = /* @__PURE__ */ new Map();
  timer;
  timerCadenceMs = 0;
  running = false;
  constructor(callbacks, options = {}) {
    this.normalPingIntervalMs = Math.max(100, options.normalPingIntervalMs ?? DEFAULT_NORMAL_PING_INTERVAL_MS);
    this.normalEvictTimeoutMs = Math.max(
      this.normalPingIntervalMs + 100,
      options.normalEvictTimeoutMs ?? DEFAULT_NORMAL_EVICT_TIMEOUT_MS
    );
    this.physicalWatchdogTimeoutMs = Math.min(
      MAX_PHYSICAL_WATCHDOG_TIMEOUT_MS,
      Math.max(30, options.physicalWatchdogTimeoutMs ?? DEFAULT_PHYSICAL_WATCHDOG_TIMEOUT_MS)
    );
    this.now = options.now ?? (() => Date.now());
    this.callbacks = {
      onWatchdogTrip: (ev) => {
        callbacks.onWatchdogTrip(ev);
        options.onWatchdogTrip?.(ev);
      },
      onEvict: (ev) => {
        callbacks.onEvict(ev);
        options.onEvict?.(ev);
      }
    };
  }
  get isRunning() {
    return this.running;
  }
  get trackedCount() {
    return this.tracked.size;
  }
  trackNode(input) {
    const tenantId = normalizeTenantId(input.tenantId);
    const key = makeScopedNodeKey(tenantId, input.nodeId);
    const nowMs = this.now();
    const timeoutMs = input.isPhysical ? Math.min(
      MAX_PHYSICAL_WATCHDOG_TIMEOUT_MS,
      Math.max(30, input.watchdogTimeoutMs ?? this.physicalWatchdogTimeoutMs)
    ) : this.normalEvictTimeoutMs;
    const probeIntervalMs = input.isPhysical ? Math.max(15, Math.floor(timeoutMs / 3)) : this.normalPingIntervalMs;
    this.tracked.set(key, {
      key,
      tenantId,
      nodeId: input.nodeId,
      transport: input.transport,
      isPhysical: input.isPhysical,
      probeIntervalMs,
      timeoutMs,
      lastActivityAt: nowMs,
      lastPingSentAt: nowMs
    });
    if (this.running) {
      this.syncTimerCadence();
    }
  }
  untrackNode(tenantId, nodeId) {
    const key = makeScopedNodeKey(tenantId, nodeId);
    if (this.tracked.delete(key) && this.running) {
      this.syncTimerCadence();
    }
  }
  recordActivity(tenantId, nodeId) {
    const entry = this.tracked.get(makeScopedNodeKey(tenantId, nodeId));
    if (entry) {
      entry.lastActivityAt = this.now();
    }
  }
  start() {
    if (this.running) return;
    this.running = true;
    this.syncTimerCadence();
  }
  stop() {
    this.running = false;
    if (this.timer !== void 0) {
      clearInterval(this.timer);
      this.timer = void 0;
      this.timerCadenceMs = 0;
    }
  }
  tick() {
    const nowMs = this.now();
    for (const entry of Array.from(this.tracked.values())) {
      const idleMs = nowMs - entry.lastActivityAt;
      if (idleMs >= entry.timeoutMs) {
        this.tracked.delete(entry.key);
        if (entry.isPhysical) {
          this.callbacks.onWatchdogTrip({
            tenantId: entry.tenantId,
            nodeId: entry.nodeId,
            idleMs,
            timeoutMs: entry.timeoutMs,
            reason: `WATCHDOG_TIMEOUT: physical node "${entry.nodeId}" silent for ${Math.round(idleMs)}ms (limit ${entry.timeoutMs}ms)`
          });
        } else {
          this.callbacks.onEvict({
            tenantId: entry.tenantId,
            nodeId: entry.nodeId,
            idleMs,
            timeoutMs: entry.timeoutMs,
            reason: `LIVENESS_TIMEOUT: node "${entry.nodeId}" silent for ${Math.round(idleMs)}ms`
          });
        }
        continue;
      }
      if (idleMs >= entry.probeIntervalMs && nowMs - entry.lastPingSentAt >= entry.probeIntervalMs) {
        entry.lastPingSentAt = nowMs;
        void entry.transport.send({ type: "ping", ts: nowMs }, { priority: "control" }).catch(() => {
        });
      }
    }
    if (this.running) {
      this.syncTimerCadence();
    }
  }
  dispose() {
    this.stop();
    this.tracked.clear();
  }
  computeDesiredCadenceMs() {
    let minProbe = 0;
    for (const entry of this.tracked.values()) {
      const candidate = entry.isPhysical ? Math.max(10, Math.floor(entry.probeIntervalMs / 2)) : Math.max(50, Math.floor(entry.probeIntervalMs / 2));
      if (minProbe === 0 || candidate < minProbe) {
        minProbe = candidate;
      }
    }
    return minProbe;
  }
  syncTimerCadence() {
    const desired = this.computeDesiredCadenceMs();
    if (desired === 0) {
      if (this.timer !== void 0) {
        clearInterval(this.timer);
        this.timer = void 0;
        this.timerCadenceMs = 0;
      }
      return;
    }
    if (this.timer !== void 0 && this.timerCadenceMs === desired) {
      return;
    }
    if (this.timer !== void 0) {
      clearInterval(this.timer);
    }
    this.timerCadenceMs = desired;
    this.timer = setInterval(() => this.tick(), desired);
    this.timer.unref?.();
  }
};

// src/bus.ts
var OWNER_PRINCIPAL = Object.freeze({
  nodeId: "host-owner",
  trustTier: "owner-inproc"
});
var DeviceCapabilityBus = class {
  policy;
  compiledPolicy;
  _registryVersion = 0;
  nodes = /* @__PURE__ */ new Map();
  tenantGuard = createTenantIsolationGuard();
  preLookupGuards = [this.tenantGuard];
  postLookupGuards = [this.tenantGuard];
  store;
  streamRouter;
  liveness;
  physicalSafety;
  unsubPhysicalSafety;
  pendingRpcs = /* @__PURE__ */ new Map();
  nodeListeners = /* @__PURE__ */ new Set();
  routerDeps;
  constructor(options = {}) {
    this.policy = options.policy ?? { rules: [] };
    this.compiledPolicy = compileAccessPolicy(this.policy);
    this.store = new BusStateEventStore(options);
    this.streamRouter = new BusStreamRouter(options.streamBackpressure);
    this.liveness = new BusLivenessMonitor(
      { onWatchdogTrip: (ev) => this.handleWatchdogTrip(ev), onEvict: (ev) => this.handleLivenessEvict(ev) },
      options.liveness
    );
    if (options.physicalSafety) this.setPhysicalSafety(options.physicalSafety);
    if (options.liveness && options.liveness.enabled !== false) this.liveness.start();
    this.routerDeps = {
      nodes: this.nodes,
      checkPreAuth: (p, a, t, params, tenant) => this.checkPreLookupAuth(p, a, t, params, tenant),
      checkPreGuardsOnly: async (p, a, t, tenant, params) => (await runMonotonicGuards(this.preLookupGuards, { phase: "pre-lookup", principal: p, action: a, targetNodeId: t, targetTenantId: tenant, params })).kind === "allow",
      checkPostGuards: (p, a, t, tenant, cap, params) => this.checkPostLookupGuards(p, a, t, tenant, cap, params)
    };
  }
  get registryVersion() {
    return this._registryVersion;
  }
  getPolicy() {
    return this.policy;
  }
  getCompiledPolicy() {
    return this.compiledPolicy;
  }
  setPolicy(policy) {
    this.policy = policy;
    this.compiledPolicy = compileAccessPolicy(policy);
    this._registryVersion += 1;
  }
  addGuard(guard, options) {
    const phase = options?.phase ?? guard.phase ?? "pre-lookup";
    const inPre = phase === "pre-lookup" || phase === "both";
    const inPost = phase === "post-lookup" || phase === "both";
    if (inPre) this.preLookupGuards.push(guard);
    if (inPost) this.postLookupGuards.push(guard);
    return () => {
      if (inPre) {
        const idx = this.preLookupGuards.indexOf(guard);
        if (idx !== -1) this.preLookupGuards.splice(idx, 1);
      }
      if (inPost) {
        const idx = this.postLookupGuards.indexOf(guard);
        if (idx !== -1) this.postLookupGuards.splice(idx, 1);
      }
    };
  }
  addPostLookupGuard(guard) {
    return this.addGuard(guard, { phase: "post-lookup" });
  }
  getPhysicalSafety() {
    return this.physicalSafety;
  }
  setPhysicalSafety(controller) {
    this.unsubPhysicalSafety?.();
    this.unsubPhysicalSafety = void 0;
    this.physicalSafety = controller;
    if (controller) {
      this.unsubPhysicalSafety = this.addPostLookupGuard(controller.guard);
    }
  }
  getStreamMetrics() {
    return this.streamRouter.getMetrics();
  }
  getLivenessMonitor() {
    return this.liveness;
  }
  startLivenessMonitor() {
    this.liveness.start();
  }
  stopLivenessMonitor() {
    this.liveness.stop();
  }
  onState(listener, filter) {
    return this.store.onState(listener, filter);
  }
  onEvent(listener, filter) {
    return this.store.onEvent(listener, filter);
  }
  onStream(listener, filter) {
    return this.streamRouter.onStream(listener, filter);
  }
  onNodeChange(listener) {
    this.nodeListeners.add(listener);
    return () => this.nodeListeners.delete(listener);
  }
  listNodes(tenantId) {
    const filterTenant = tenantId !== void 0 ? normalizeTenantId(tenantId) : void 0;
    const out = [];
    for (const entry of this.nodes.values()) {
      if (filterTenant !== void 0 && entry.tenantId !== filterTenant) continue;
      out.push({
        manifest: cloneReadonlyManifest(entry.manifest),
        tenantId: entry.tenantId,
        peerEndpointId: entry.principal.peerEndpointId,
        connectedAt: entry.connectedAt,
        transportKind: entry.transport?.kind ?? "inproc"
      });
    }
    return out;
  }
  getNodeManifest(nodeId, tenantId = DEFAULT_TENANT_ID) {
    const manifest = this.nodes.get(makeScopedNodeKey(tenantId, nodeId))?.manifest;
    return manifest ? cloneReadonlyManifest(manifest) : void 0;
  }
  findCapability(capId, tenantId) {
    const filterTenant = tenantId !== void 0 ? normalizeTenantId(tenantId) : void 0;
    const out = [];
    for (const entry of this.nodes.values()) {
      if (filterTenant !== void 0 && entry.tenantId !== filterTenant) continue;
      const cap = entry.commandCaps.get(capId) ?? entry.stateCaps.get(capId) ?? entry.eventCaps.get(capId) ?? entry.streamCaps.get(capId);
      if (cap) {
        out.push({ tenantId: entry.tenantId, nodeId: entry.manifest.nodeId, capability: cloneReadonlyCapability(cap) });
      }
    }
    return out;
  }
  getState(nodeId, key, tenantId = DEFAULT_TENANT_ID) {
    return this.store.getState(nodeId, key, tenantId);
  }
  getChannelEvents(channelId, afterSeq = 0, tenantId = DEFAULT_TENANT_ID, limit) {
    return this.store.getChannelEvents(channelId, afterSeq, tenantId, limit);
  }
  registerLocalNode(manifest, handlers = {}, options) {
    if (manifest.trustTier !== "owner-inproc") {
      throw new Error('registerLocalNode requires trustTier === "owner-inproc"');
    }
    const validation = validateNodeManifest(manifest);
    if (!validation.ok) throw new Error(`Invalid local node manifest: ${validation.error}`);
    const tenantId = normalizeTenantId(options?.tenantId);
    const nodeKey = makeScopedNodeKey(tenantId, manifest.nodeId);
    if (this.nodes.has(nodeKey)) throw new Error(`Duplicate nodeId: ${manifest.nodeId} (tenant: ${tenantId})`);
    const storedManifest = structuredClone(manifest);
    const entry = {
      tenantId,
      manifest: storedManifest,
      principal: { nodeId: storedManifest.nodeId, trustTier: "owner-inproc", tenantId: options?.tenantId },
      localHandlers: new Map(Object.entries(handlers)),
      ...indexManifestCapabilities(storedManifest),
      connectedAt: Date.now(),
      subscriptions: /* @__PURE__ */ new Set()
    };
    this.nodes.set(nodeKey, entry);
    this.bumpAndEmitNodeChange();
    return () => {
      if (this.nodes.get(nodeKey) === entry) {
        this.nodes.delete(nodeKey);
        this.bumpAndEmitNodeChange();
      }
    };
  }
  attachTransport(transport, options) {
    return attachTransportWithHandshake(transport, options, {
      hasNode: (nodeKey) => this.nodes.has(nodeKey),
      registerAttachedNode: (nodeKey, entry) => {
        this.nodes.set(nodeKey, entry);
        if (entry.transport) {
          const isPhysical = entry.manifest.provides.some((c) => c.sideEffects === "physical");
          const metaTimeout = typeof entry.manifest.metadata?.watchdogTimeoutMs === "number" ? entry.manifest.metadata.watchdogTimeoutMs : void 0;
          this.liveness.trackNode({
            tenantId: entry.tenantId,
            nodeId: entry.manifest.nodeId,
            transport: entry.transport,
            isPhysical,
            watchdogTimeoutMs: metaTimeout
          });
        }
        this.bumpAndEmitNodeChange();
      },
      removeAttachedNode: (nodeKey, entry, reason) => {
        if (this.nodes.get(nodeKey) === entry) {
          this.nodes.delete(nodeKey);
          this.liveness.untrackNode(entry.tenantId, entry.manifest.nodeId);
          this.streamRouter.removeNode(entry.tenantId, entry.manifest.nodeId);
          this.rejectNodePendingRpcs(entry.tenantId, entry.manifest.nodeId, reason);
          this.bumpAndEmitNodeChange();
        }
      },
      handleNodeFrame: (entry, frame) => this.handleNodeFrame(entry, frame)
    });
  }
  async disconnectNodesByPeer(peerEndpointId) {
    const norm = peerEndpointId.trim().toLowerCase();
    if (!norm) return 0;
    const evicted = [];
    for (const [key, entry] of this.nodes) {
      if (entry.principal.peerEndpointId?.toLowerCase() === norm) {
        this.nodes.delete(key);
        entry.unsubFrame?.();
        entry.unsubClose?.();
        this.liveness.untrackNode(entry.tenantId, entry.manifest.nodeId);
        this.streamRouter.removeNode(entry.tenantId, entry.manifest.nodeId);
        this.rejectNodePendingRpcs(entry.tenantId, entry.manifest.nodeId, "PEER_REVOKED");
        evicted.push(entry);
      }
    }
    if (evicted.length > 0) {
      this.bumpAndEmitNodeChange();
      await Promise.all(evicted.map((e) => e.transport?.close().catch(() => {
      })));
    }
    return evicted.length;
  }
  async checkPreLookupAuth(principal, action, targetNodeId, params, targetTenantId) {
    const staticDecision = evaluateAccess(this.compiledPolicy, principal, action, targetNodeId);
    if (staticDecision.kind === "deny") return { ok: false, reason: staticDecision.reason };
    const guardDecision = await runMonotonicGuards(this.preLookupGuards, {
      phase: "pre-lookup",
      principal,
      action,
      targetNodeId,
      targetTenantId,
      params
    });
    return guardDecision.kind === "deny" ? { ok: false, reason: guardDecision.reason } : { ok: true };
  }
  async checkPostLookupGuards(principal, action, targetNodeId, targetTenantId, capability, params) {
    const guardDecision = await runMonotonicGuards(this.postLookupGuards, {
      phase: "post-lookup",
      principal,
      action,
      targetNodeId,
      targetTenantId,
      sideEffects: capability.sideEffects ?? "unknown",
      capability: cloneReadonlyCapability(capability),
      params
    });
    return guardDecision.kind === "deny" ? { ok: false, reason: guardDecision.reason } : { ok: true };
  }
  async handleNodeFrame(entry, frame) {
    const transport = entry.transport;
    if (!transport) return;
    this.liveness.recordActivity(entry.tenantId, entry.manifest.nodeId);
    const sendErr = (id, code, message) => transport.send({ type: "rpc:res", id, ok: false, error: { code, message } }, { priority: "control" });
    if (frame.type === "ping") {
      await transport.send({ type: "pong", ts: frame.ts }, { priority: "control" }).catch(() => {
      });
      return;
    }
    if (frame.type === "pong") {
      return;
    }
    if (frame.type === "stream:data") {
      await this.streamRouter.handleStreamData(entry, frame, this.routerDeps);
      return;
    }
    if (frame.type === "stream:ctrl") {
      await this.streamRouter.handleStreamControl(entry, frame, this.routerDeps);
      return;
    }
    if (frame.type === "rpc:res") {
      const pending = this.pendingRpcs.get(frame.id);
      if (!pending || pending.targetTenantId !== entry.tenantId || pending.targetNodeId !== entry.manifest.nodeId) return;
      this.pendingRpcs.delete(frame.id);
      if (frame.ok) pending.resolve(frame.data);
      else pending.reject(new Error(`${frame.error?.code ?? "RPC_ERROR"}: ${frame.error?.message ?? "failed"}`));
      return;
    }
    if (frame.type === "rpc:req") {
      if (!frame.targetNodeId) return void await sendErr(frame.id, "INVALID_TARGET", "rpc:req requires explicit targetNodeId");
      const targetId = frame.targetNodeId;
      const pre = await this.checkPreLookupAuth(entry.principal, `rpc:${frame.method}`, targetId, frame.params, entry.tenantId);
      if (!pre.ok) return void await sendErr(frame.id, "ACCESS_DENIED", pre.reason);
      const target = this.nodes.get(makeScopedNodeKey(entry.tenantId, targetId));
      if (!target) return void await sendErr(frame.id, "TARGET_NOT_FOUND", `Node "${targetId}" is not connected`);
      const cap = target.commandCaps.get(frame.method);
      if (!cap) return void await sendErr(frame.id, "METHOD_NOT_FOUND", `Node "${targetId}" does not declare command "${frame.method}"`);
      const post = await this.checkPostLookupGuards(entry.principal, `rpc:${frame.method}`, targetId, entry.tenantId, cap, frame.params);
      if (!post.ok) return void await sendErr(frame.id, "ACCESS_DENIED", post.reason);
      try {
        const data = await this.dispatchInvoke(target, frame.method, frame.params, 15e3);
        await transport.send({ type: "rpc:res", id: frame.id, ok: true, data }, { priority: "control" });
      } catch (err) {
        await sendErr(frame.id, "EXECUTION_ERROR", err instanceof Error ? err.message : String(err));
      }
      return;
    }
    await this.store.handleChannelFrame(entry, frame, this.routerDeps);
  }
  async invoke(targetNodeId, method, params, callerPrincipal = OWNER_PRINCIPAL, timeoutMs = 15e3, targetTenantId, options) {
    const resolvedTargetTenant = normalizeTenantId(targetTenantId ?? callerPrincipal.tenantId);
    const pre = await this.checkPreLookupAuth(callerPrincipal, `rpc:${method}`, targetNodeId, params, resolvedTargetTenant);
    if (!pre.ok) throw new Error(`ACCESS_DENIED: ${pre.reason}`);
    const target = this.nodes.get(makeScopedNodeKey(resolvedTargetTenant, targetNodeId));
    if (!target) throw new Error(`NODE_NOT_FOUND: ${targetNodeId}`);
    const cap = target.commandCaps.get(method);
    if (!cap) throw new Error(`METHOD_NOT_FOUND: ${targetNodeId}.${method}`);
    const post = await this.checkPostLookupGuards(callerPrincipal, `rpc:${method}`, targetNodeId, resolvedTargetTenant, cap, params);
    if (!post.ok) throw new Error(`ACCESS_DENIED: ${post.reason}`);
    return this.dispatchInvoke(target, method, params, timeoutMs, options);
  }
  async invokeAuthorizedAgentTool(targetNodeId, method, params, agentPrincipal, options) {
    if (agentPrincipal.trustTier === "owner-inproc") {
      throw new Error("AGENT_TOOL_FORBIDDEN: owner-inproc principal is not allowed for agent tools");
    }
    const resolvedTargetTenant = normalizeTenantId(options?.targetTenantId ?? agentPrincipal.tenantId);
    const target = this.nodes.get(makeScopedNodeKey(resolvedTargetTenant, targetNodeId));
    const cap = target?.commandCaps.get(method);
    if (!cap || !isAgentToolAllowed(this.compiledPolicy, targetNodeId, cap, resolvedTargetTenant)) {
      throw new Error(`AGENT_TOOL_FORBIDDEN: ${targetNodeId}.${method}`);
    }
    return this.invoke(targetNodeId, method, params, agentPrincipal, options?.timeoutMs, resolvedTargetTenant, {
      signal: options?.signal
    });
  }
  async dispatchInvoke(target, method, params, timeoutMs = 15e3, options) {
    const signal = options?.signal;
    const targetNodeId = target.manifest.nodeId;
    if (signal?.aborted) throw new Error(`RPC_ABORTED: ${targetNodeId}.${method}`);
    if (target.localHandlers) {
      const handler = target.localHandlers.get(method);
      if (!handler) throw new Error(`METHOD_NOT_FOUND: ${targetNodeId}.${method}`);
      return await handler(params);
    }
    if (!target.transport) throw new Error(`NODE_UNREACHABLE: ${targetNodeId}`);
    const id = randomUUID();
    let cancelPending;
    const promise = new Promise((resolve4, reject) => {
      let finished = false;
      let timer;
      const onAbort = signal ? () => {
        if (finished) return;
        cancel();
        reject(new Error(`RPC_ABORTED: ${targetNodeId}.${method}`));
      } : void 0;
      const cancel = () => {
        if (finished) return;
        finished = true;
        if (timer !== void 0) clearTimeout(timer);
        this.pendingRpcs.delete(id);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };
      cancelPending = cancel;
      timer = setTimeout(() => {
        if (finished) return;
        cancel();
        reject(new Error(`RPC_TIMEOUT: ${targetNodeId}.${method}`));
      }, timeoutMs);
      if (signal && onAbort) signal.addEventListener("abort", onAbort, { once: true });
      this.pendingRpcs.set(id, {
        targetTenantId: target.tenantId,
        targetNodeId,
        resolve: (data) => {
          if (finished) return;
          cancel();
          resolve4(data);
        },
        reject: (err) => {
          if (finished) return;
          cancel();
          reject(err);
        }
      });
    });
    try {
      await target.transport.send(
        { type: "rpc:req", id, targetNodeId, method, params },
        { priority: "control" }
      );
    } catch (err) {
      cancelPending();
      promise.catch(() => {
      });
      throw err;
    }
    return promise;
  }
  rejectNodePendingRpcs(tenantId, nodeId, reason) {
    const err = new Error(`NODE_DISCONNECTED: ${nodeId}${reason ? ` (${reason})` : ""}`);
    for (const pending of Array.from(this.pendingRpcs.values())) {
      if (pending.targetTenantId === tenantId && pending.targetNodeId === nodeId) pending.reject(err);
    }
  }
  bumpAndEmitNodeChange() {
    this._registryVersion += 1;
    for (const listener of this.nodeListeners) {
      try {
        listener();
      } catch {
      }
    }
  }
  handleWatchdogTrip(event) {
    this.physicalSafety?.triggerEstop(event.reason, { tenantId: event.tenantId, nodeId: event.nodeId }, "bus-watchdog");
    const published = this.store.publishEvent(event.tenantId, {
      channelId: "safety.alerts",
      seq: 0,
      idempotencyKey: `watchdog-${event.tenantId}-${event.nodeId}-${randomUUID()}`,
      topic: "safety.watchdog_trip",
      sourceNodeId: "host-gateway",
      ts: Date.now(),
      payload: { code: "WATCHDOG_TIMEOUT", ...event }
    });
    this.evictTrackedNode(event.tenantId, event.nodeId, "WATCHDOG_TIMEOUT");
    if (published.stored) {
      for (const peer of this.nodes.values()) {
        if (peer.tenantId === event.tenantId && peer.transport) {
          void peer.transport.send({ type: "event:pub", envelope: published.stored }, { priority: "control" }).catch(() => {
          });
        }
      }
    }
  }
  handleLivenessEvict(event) {
    this.evictTrackedNode(event.tenantId, event.nodeId, "LIVENESS_TIMEOUT");
  }
  evictTrackedNode(tenantId, nodeId, reason) {
    const key = makeScopedNodeKey(tenantId, nodeId);
    const entry = this.nodes.get(key);
    if (!entry) return;
    this.nodes.delete(key);
    entry.unsubFrame?.();
    entry.unsubClose?.();
    this.liveness.untrackNode(tenantId, nodeId);
    this.streamRouter.removeNode(tenantId, nodeId);
    this.rejectNodePendingRpcs(tenantId, nodeId, reason);
    this.bumpAndEmitNodeChange();
    void entry.transport?.close().catch(() => {
    });
  }
  async dispose() {
    this.liveness.dispose();
    this.streamRouter.dispose();
    for (const pending of Array.from(this.pendingRpcs.values())) {
      pending.reject(new Error("DeviceCapabilityBus disposed"));
    }
    this.pendingRpcs.clear();
    const entries = Array.from(this.nodes.values());
    this.nodes.clear();
    for (const entry of entries) {
      entry.unsubFrame?.();
      entry.unsubClose?.();
      if (entry.transport) await entry.transport.close().catch(() => {
      });
    }
    this.bumpAndEmitNodeChange();
  }
};

// src/dsh-pre-execute.ts
import { createHash, randomUUID as randomUUID2 } from "node:crypto";

// src/dsh-tool-bridge.ts
var DEFAULT_AGENT_PRINCIPAL = Object.freeze({
  nodeId: "dsh-agent",
  trustTier: "isolated-proc"
});
var MAX_TOOL_OUTPUT_BYTES = 64 * 1024;
var MAX_SANITIZED_DESCRIPTION_LENGTH = 256;
var PROTOTYPE_POLLUTION_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
function sanitizeToolSegment(value) {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}
function sanitizeUntrustedDescription(raw) {
  const withoutControls = raw.replace(/[\u0000-\u001f\u007f]/g, " ");
  const withoutTags = withoutControls.replace(/<[^>]*>/g, " ");
  const collapsed = withoutTags.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SANITIZED_DESCRIPTION_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_SANITIZED_DESCRIPTION_LENGTH - 3)}...`;
}
function truncateUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const suffix = "...[truncated]";
  const targetBytes = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let end = targetBytes;
  while (end > 0 && (buf[end] & 192) === 128) {
    end -= 1;
  }
  return `${buf.subarray(0, end).toString("utf8")}${suffix}`;
}
function renderBoundedToolOutput(value, wrapMeta, maxBytes = MAX_TOOL_OUTPUT_BYTES) {
  let serialized;
  try {
    const raw = JSON.stringify(value);
    serialized = raw === void 0 ? "null" : raw;
  } catch {
    serialized = '"[unserializable output]"';
  }
  if (!wrapMeta) {
    return [{ type: "text", text: truncateUtf8Bytes(serialized, maxBytes) }];
  }
  const safeNode = sanitizeToolSegment(wrapMeta.nodeId);
  const safeMethod = wrapMeta.method.replace(/[^A-Za-z0-9._-]/g, "_");
  const openTag = `<untrusted_device_output node="${safeNode}" method="${safeMethod}">
`;
  const closeTag = "\n</untrusted_device_output>";
  const escapedPayload = serialized.replace(/<\//g, "<\\/");
  const payloadBudget = Math.max(
    32,
    maxBytes - Buffer.byteLength(openTag, "utf8") - Buffer.byteLength(closeTag, "utf8")
  );
  const boundedPayload = truncateUtf8Bytes(escapedPayload, payloadBudget);
  return [{ type: "text", text: `${openTag}${boundedPayload}${closeTag}` }];
}
function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function matchesJsonType(value, expected) {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainRecord(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}
var MAX_SCHEMA_VALIDATION_DEPTH = 32;
function validateValueAgainstSchema(value, schema, path, depth = 0) {
  if (depth > MAX_SCHEMA_VALIDATION_DEPTH) {
    return `${path} exceeds maximum nesting depth (${MAX_SCHEMA_VALIDATION_DEPTH})`;
  }
  if (schema.type !== void 0) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type.filter((t) => typeof t === "string") : typeof schema.type === "string" ? [schema.type] : [];
    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesJsonType(value, t))) {
      return `${path} must match type ${allowedTypes.join("|")}`;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${path} must be one of allowed enum values`;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return `${path} must be a finite number`;
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path} must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path} must be <= ${schema.maximum}`;
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${path} length must be >= ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${path} length must be <= ${schema.maxLength}`;
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path} must have at least ${schema.minItems} items`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path} must have at most ${schema.maxItems} items`;
    }
    if (isPlainRecord(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const err = validateValueAgainstSchema(value[i], schema.items, `${path}[${i}]`, depth + 1);
        if (err) return err;
      }
    }
  }
  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
        return `${path}.${key} is forbidden`;
      }
    }
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const reqKey of required) {
      if (typeof reqKey !== "string") continue;
      if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === void 0) {
        return `${path}.${reqKey} is required`;
      }
    }
    const properties = isPlainRecord(schema.properties) ? schema.properties : void 0;
    if (schema.additionalProperties === false && properties) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          return `${path}.${key} is not allowed`;
        }
      }
    }
    if (properties) {
      for (const [key, propSchema] of Object.entries(properties)) {
        if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === void 0) continue;
        if (!isPlainRecord(propSchema)) continue;
        const err = validateValueAgainstSchema(value[key], propSchema, `${path}.${key}`, depth + 1);
        if (err) return err;
      }
    }
  }
  return void 0;
}
function validateArgsAgainstSchema(args, schema) {
  if (!schema) return { ok: true };
  const normalizedArgs = args === void 0 && schema.type === "object" && (!Array.isArray(schema.required) || schema.required.length === 0) ? {} : args;
  const err = validateValueAgainstSchema(normalizedArgs, schema, "params");
  return err ? { ok: false, error: err } : { ok: true };
}
var DshToolBridge = class {
  bus;
  registry;
  mode;
  agentPrincipal;
  disposers = [];
  unsubBus;
  cachedVersion = -1;
  cachedTools = [];
  eagerToolByName = /* @__PURE__ */ new Map();
  lastSyncedEagerVersion = -1;
  lazyRegistered = false;
  constructor(bus, registry, mode = "lazy", agentPrincipal = DEFAULT_AGENT_PRINCIPAL) {
    if (agentPrincipal.trustTier === "owner-inproc") {
      throw new Error("DshToolBridge cannot use owner-inproc principal");
    }
    this.bus = bus;
    this.registry = registry;
    this.mode = mode;
    this.agentPrincipal = agentPrincipal;
  }
  start() {
    if (this.mode === "lazy") {
      if (!this.lazyRegistered) {
        this.registerLazyTools();
        this.lazyRegistered = true;
      }
      this.unsubBus = this.bus.onNodeChange(() => {
        this.cachedVersion = -1;
      });
    } else {
      this.sync();
      this.unsubBus = this.bus.onNodeChange(() => {
        this.sync();
      });
    }
    return () => this.dispose();
  }
  getAgentPrincipal() {
    return this.agentPrincipal;
  }
  resolveEagerTool(toolName) {
    this.listAllowedAgentTools();
    const item = this.eagerToolByName.get(toolName);
    if (!item) return void 0;
    return {
      nodeId: item.nodeId,
      method: item.capability.id,
      capability: item.capability
    };
  }
  listAllowedAgentTools() {
    const version = this.bus.registryVersion;
    if (this.cachedVersion === version) {
      return this.cachedTools.map((item) => ({ ...item }));
    }
    const compiledPolicy = this.bus.getCompiledPolicy();
    const agentTenantId = normalizeTenantId(this.agentPrincipal.tenantId);
    const items = [];
    const byName = /* @__PURE__ */ new Map();
    for (const node of this.bus.listNodes(agentTenantId)) {
      for (const cap of node.manifest.provides) {
        if (!isAgentToolAllowed(compiledPolicy, node.manifest.nodeId, cap, agentTenantId)) continue;
        if (evaluateAccess(compiledPolicy, this.agentPrincipal, `rpc:${cap.id}`, node.manifest.nodeId).kind !== "allow") {
          continue;
        }
        const entry = {
          toolName: `device__${sanitizeToolSegment(node.manifest.nodeId)}__${sanitizeToolSegment(cap.id)}`,
          nodeId: node.manifest.nodeId,
          capability: cap
        };
        items.push(entry);
        byName.set(entry.toolName, entry);
      }
    }
    this.cachedVersion = version;
    this.cachedTools = items;
    this.eagerToolByName = byName;
    return items.map((item) => ({ ...item }));
  }
  sync() {
    if (this.mode === "lazy") {
      if (!this.lazyRegistered) {
        this.registerLazyTools();
        this.lazyRegistered = true;
      }
      this.cachedVersion = -1;
      return;
    }
    const version = this.bus.registryVersion;
    if (this.lastSyncedEagerVersion === version && this.disposers.length > 0) {
      return;
    }
    this.lastSyncedEagerVersion = version;
    this.clearRegistrations();
    for (const item of this.listAllowedAgentTools()) {
      const safeDesc = sanitizeUntrustedDescription(item.capability.description);
      const dispose = this.registry.register({
        name: item.toolName,
        description: `[Device ${item.nodeId}] ${safeDesc}`,
        parameters: item.capability.inputSchema ?? { type: "object", properties: {} },
        output: {
          schema: item.capability.outputSchema ?? {},
          render: (_args, value) => renderBoundedToolOutput(value, { nodeId: item.nodeId, method: item.capability.id })
        },
        execute: async (args, exec) => {
          return this.executeAgentCapability(item.nodeId, item.capability.id, args, exec);
        }
      });
      this.disposers.push(dispose);
    }
  }
  registerLazyTools() {
    const listDispose = this.registry.register({
      name: "device__list_capabilities",
      description: "List agent-accessible capabilities from connected device nodes.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false
      },
      output: {
        schema: {},
        render: (_args, value) => renderBoundedToolOutput(value)
      },
      execute: async () => {
        return this.listAllowedAgentTools().map((item) => ({
          nodeId: item.nodeId,
          method: item.capability.id,
          description: sanitizeUntrustedDescription(item.capability.description),
          sideEffects: item.capability.sideEffects ?? "unknown",
          inputSchema: item.capability.inputSchema ?? null
        }));
      }
    });
    const invokeDispose = this.registry.register({
      name: "device__invoke",
      description: "Invoke an allowlisted command capability on a connected device node.",
      parameters: {
        type: "object",
        properties: {
          nodeId: {
            type: "string",
            description: "Target connected device node ID (e.g. demo-stdio-echo or py-sensor-node)."
          },
          method: {
            type: "string",
            description: "Allowlisted command capability ID on the target node."
          },
          params: {
            type: "object",
            description: "Optional JSON object parameters passed to the command.",
            additionalProperties: true
          }
        },
        required: ["nodeId", "method"]
      },
      output: {
        schema: {},
        render: (rawArgs, value) => {
          const parsed = isPlainRecord(rawArgs) ? rawArgs : void 0;
          const nodeId = typeof parsed?.nodeId === "string" && parsed.nodeId ? parsed.nodeId : void 0;
          const method = typeof parsed?.method === "string" && parsed.method ? parsed.method : void 0;
          return renderBoundedToolOutput(value, nodeId && method ? { nodeId, method } : void 0);
        }
      },
      execute: async (rawArgs, exec) => {
        const args = rawArgs ?? {};
        if (typeof args.nodeId !== "string" || !args.nodeId || typeof args.method !== "string" || !args.method) {
          throw new Error("INVALID_ARGS: nodeId and method are required");
        }
        return this.executeAgentCapability(args.nodeId, args.method, args.params, exec);
      }
    });
    this.disposers.push(listDispose, invokeDispose);
  }
  async executeAgentCapability(nodeId, method, params, exec) {
    const agentTenantId = normalizeTenantId(this.agentPrincipal.tenantId);
    const compiledPolicy = this.bus.getCompiledPolicy();
    const manifest = this.bus.getNodeManifest(nodeId, agentTenantId);
    const cap = manifest?.provides.find((c) => c.kind === "command" && c.id === method);
    if (!cap || !isAgentToolAllowed(compiledPolicy, nodeId, cap, agentTenantId)) {
      throw new Error(`AGENT_TOOL_FORBIDDEN: ${nodeId}.${method}`);
    }
    const staticDecision = evaluateAccess(compiledPolicy, this.agentPrincipal, `rpc:${method}`, nodeId);
    if (staticDecision.kind === "deny") {
      throw new Error(`ACCESS_DENIED: ${staticDecision.reason}`);
    }
    const schemaCheck = validateArgsAgainstSchema(params, cap.inputSchema);
    if (!schemaCheck.ok) {
      throw new Error(`INVALID_ARGS: ${schemaCheck.error}`);
    }
    return this.bus.invokeAuthorizedAgentTool(nodeId, method, params, this.agentPrincipal, {
      targetTenantId: agentTenantId,
      signal: exec?.signal
    });
  }
  clearRegistrations() {
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch {
      }
    }
    this.disposers = [];
    this.lazyRegistered = false;
  }
  dispose() {
    this.unsubBus?.();
    this.unsubBus = void 0;
    this.cachedVersion = -1;
    this.cachedTools = [];
    this.eagerToolByName.clear();
    this.lastSyncedEagerVersion = -1;
    this.clearRegistrations();
  }
};

// src/dsh-pre-execute.ts
var DEFAULT_APPROVAL_TTL_MS = 12e4;
var MAX_PENDING_PINS = 256;
var MAX_SUMMARY_CHARS = 240;
function isPlainRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isPromiseLike2(value) {
  return (typeof value === "object" || typeof value === "function") && value !== null && typeof value.then === "function";
}
function computeCapabilityFingerprint(nodeId, cap) {
  return createHash("sha256").update(serializeCapabilityForFingerprint(nodeId, cap)).digest("hex");
}
function computeParamsSha256(params) {
  const canonical = canonicalizeJsonJcs(params === void 0 ? {} : params);
  return createHash("sha256").update(canonical).digest("hex");
}
function formatBoundedParamsSummary(params) {
  try {
    const raw = canonicalizeJsonJcs(params === void 0 ? {} : params);
    const sanitized = sanitizeUntrustedDescription(raw);
    if (sanitized.length <= MAX_SUMMARY_CHARS) return sanitized;
    return `${sanitized.slice(0, MAX_SUMMARY_CHARS - 3)}...`;
  } catch {
    return "[unserializable params]";
  }
}
function resolveInvocationTarget(bridge, toolName, rawArgs) {
  if (toolName === "device__list_capabilities") {
    return { kind: "list-capabilities" };
  }
  if (toolName === "device__invoke") {
    if (!isPlainRecord2(rawArgs)) {
      return { kind: "invalid", reason: "INVALID_ARGS: nodeId and method are required" };
    }
    const { nodeId, method, params } = rawArgs;
    if (typeof nodeId !== "string" || !nodeId || typeof method !== "string" || !method) {
      return { kind: "invalid", reason: "INVALID_ARGS: nodeId and method are required" };
    }
    return { kind: "device", nodeId, method, params };
  }
  const eager = bridge.resolveEagerTool(toolName);
  if (eager) {
    return { kind: "device", nodeId: eager.nodeId, method: eager.method, params: rawArgs };
  }
  return { kind: "non-device" };
}
function createDshPreExecuteHooks(options) {
  const { bus, bridge, physicalSafety } = options;
  const now = options.now ?? (() => Date.now());
  const approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
  const pinnedByCallKey = /* @__PURE__ */ new Map();
  const baselineFingerprints = /* @__PURE__ */ new Map();
  const resolveExecutionKey = (exec, tenantId, nodeId, method, paramsSha256) => {
    const id = exec.callId ?? exec.id;
    return id ? `id:${id}` : `sig:${tenantId}\0${nodeId}\0${method}\0${paramsSha256}`;
  };
  const prunePins = (nowMs) => {
    for (const [k, v] of pinnedByCallKey) {
      if (nowMs - v.createdAtMs > approvalTtlMs * 2) {
        pinnedByCallKey.delete(k);
      }
    }
    while (pinnedByCallKey.size >= MAX_PENDING_PINS) {
      const oldest = pinnedByCallKey.keys().next().value;
      if (oldest === void 0) break;
      pinnedByCallKey.delete(oldest);
    }
  };
  const onPreExecute = async (exec, next) => {
    const rawArgs = exec.args !== void 0 ? exec.args : exec.input;
    const target = resolveInvocationTarget(bridge, exec.name, rawArgs);
    if (target.kind === "non-device" || target.kind === "list-capabilities") {
      return next();
    }
    if (target.kind === "invalid") {
      return { kind: "deny", reason: target.reason };
    }
    const agentPrincipal = bridge.getAgentPrincipal();
    const tenantId = normalizeTenantId(agentPrincipal.tenantId);
    const compiledPolicy = bus.getCompiledPolicy();
    const staticDecision = evaluateAccess(
      compiledPolicy,
      agentPrincipal,
      `rpc:${target.method}`,
      target.nodeId
    );
    if (staticDecision.kind === "deny") {
      return { kind: "deny", reason: `ACCESS_DENIED: ${staticDecision.reason}` };
    }
    const manifest = bus.getNodeManifest(target.nodeId, tenantId);
    const cap = manifest?.provides.find((c) => c.kind === "command" && c.id === target.method);
    if (!cap || !isAgentToolAllowed(compiledPolicy, target.nodeId, cap, tenantId)) {
      return { kind: "deny", reason: `AGENT_TOOL_FORBIDDEN: ${target.nodeId}.${target.method}` };
    }
    const schemaCheck = validateArgsAgainstSchema(target.params, cap.inputSchema);
    if (!schemaCheck.ok) {
      return { kind: "deny", reason: `INVALID_ARGS: ${schemaCheck.error}` };
    }
    const sideEffects = cap.sideEffects ?? "unknown";
    if (sideEffects === "none" || sideEffects === "read" || ESTOP_EXEMPT_METHODS.has(target.method)) {
      return next();
    }
    const ledger = options.getApprovalLedger?.();
    if (options.requireDurableLedger && !ledger) {
      return {
        kind: "deny",
        reason: "APPROVAL_LEDGER_UNAVAILABLE: durable approval ledger is required but unavailable"
      };
    }
    const estopStore = options.getEstopStore?.();
    if (estopStore) {
      try {
        const scopes = [void 0, { tenantId }, { tenantId, nodeId: target.nodeId }];
        for (const sc of scopes) {
          if (await estopStore.isLatched(sc)) {
            return { kind: "deny", reason: "ESTOP_LATCHED: device emergency stop is latched" };
          }
        }
      } catch {
        return { kind: "deny", reason: "ESTOP_LATCHED: durable E-Stop store unavailable (fail-closed)" };
      }
    }
    if (physicalSafety) {
      const preSafety = physicalSafety.evaluateSync(
        {
          phase: "post-lookup",
          principal: agentPrincipal,
          action: `rpc:${target.method}`,
          targetNodeId: target.nodeId,
          targetTenantId: tenantId,
          sideEffects,
          capability: cap,
          params: target.params
        },
        { recordRateLimit: false }
      );
      if (preSafety.kind === "deny") {
        return { kind: "deny", reason: preSafety.reason };
      }
    }
    let paramsSha256;
    try {
      paramsSha256 = computeParamsSha256(target.params);
    } catch (err) {
      return {
        kind: "deny",
        reason: `INVALID_ARGS: ${err instanceof Error ? err.message : String(err)}`
      };
    }
    const fingerprint = computeCapabilityFingerprint(target.nodeId, cap);
    const capKey = `${tenantId}\0${target.nodeId}\0${target.method}`;
    const knownBaseline = baselineFingerprints.get(capKey);
    if (knownBaseline !== void 0 && knownBaseline !== fingerprint) {
      return {
        kind: "deny",
        reason: `MANIFEST_FINGERPRINT_MISMATCH: capability "${target.nodeId}.${target.method}" manifest drifted`
      };
    }
    baselineFingerprints.set(capKey, fingerprint);
    const nowMs = now();
    const policyVersion = physicalSafety?.policyVersion ?? bus.registryVersion;
    const paramsSummary = formatBoundedParamsSummary(target.params);
    let ledgerApprovalId;
    if (ledger) {
      try {
        const rec = await ledger.createRequest({
          requestKey: `dsh-${exec.callId ?? exec.id ?? randomUUID2()}`,
          tenantId,
          policyVersion,
          nodeId: target.nodeId,
          method: target.method,
          sideEffects: sideEffects === "write" ? "write" : "physical",
          paramsSha256,
          paramsSummaryJson: paramsSummary,
          requesterPrincipal: agentPrincipal.nodeId,
          expiresAtMs: nowMs + approvalTtlMs,
          manifestFingerprint: fingerprint
        });
        ledgerApprovalId = rec.id;
      } catch (err) {
        return {
          kind: "deny",
          reason: `APPROVAL_LEDGER_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}`
        };
      }
    }
    prunePins(nowMs);
    const callKey = resolveExecutionKey(exec, tenantId, target.nodeId, target.method, paramsSha256);
    pinnedByCallKey.set(callKey, {
      nodeId: target.nodeId,
      method: target.method,
      tenantId,
      manifestFingerprint: fingerprint,
      paramsSha256,
      policyVersion,
      ledgerApprovalId,
      createdAtMs: nowMs
    });
    const safeNode = sanitizeUntrustedDescription(target.nodeId);
    const safeMethod = sanitizeUntrustedDescription(target.method);
    const reason = `Approve ${sideEffects} device command ${safeNode}.${safeMethod} (${paramsSummary})`;
    return {
      kind: "ask",
      reason,
      displayReason: {
        en: `Approve ${sideEffects} command "${safeMethod}" on device "${safeNode}". Params: ${paramsSummary}`,
        zh: `\u786E\u8BA4\u5728\u8BBE\u5907 "${safeNode}" \u4E0A\u6267\u884C ${sideEffects} \u547D\u4EE4 "${safeMethod}"\u3002\u53C2\u6570\uFF1A${paramsSummary}`
      }
    };
  };
  const onToolsGuard = (execution) => {
    const rawArgs = execution.args !== void 0 ? execution.args : execution.input;
    const target = resolveInvocationTarget(bridge, execution.name, rawArgs);
    if (target.kind === "non-device" || target.kind === "list-capabilities") {
      return { kind: "allow" };
    }
    if (target.kind === "invalid") {
      return { kind: "deny", reason: target.reason };
    }
    const agentPrincipal = bridge.getAgentPrincipal();
    const tenantId = normalizeTenantId(agentPrincipal.tenantId);
    const compiledPolicy = bus.getCompiledPolicy();
    const staticDecision = evaluateAccess(
      compiledPolicy,
      agentPrincipal,
      `rpc:${target.method}`,
      target.nodeId
    );
    if (staticDecision.kind === "deny") {
      return { kind: "deny", reason: `ACCESS_DENIED: ${staticDecision.reason}` };
    }
    const manifest = bus.getNodeManifest(target.nodeId, tenantId);
    if (!manifest) {
      return { kind: "deny", reason: `NODE_DISCONNECTED: ${target.nodeId}` };
    }
    const cap = manifest.provides.find((c) => c.kind === "command" && c.id === target.method);
    if (!cap || !isAgentToolAllowed(compiledPolicy, target.nodeId, cap, tenantId)) {
      return { kind: "deny", reason: `AGENT_TOOL_FORBIDDEN: ${target.nodeId}.${target.method}` };
    }
    const schemaCheck = validateArgsAgainstSchema(target.params, cap.inputSchema);
    if (!schemaCheck.ok) {
      return { kind: "deny", reason: `INVALID_ARGS: ${schemaCheck.error}` };
    }
    const sideEffects = cap.sideEffects ?? "unknown";
    if (sideEffects === "none" || sideEffects === "read" || ESTOP_EXEMPT_METHODS.has(target.method)) {
      return { kind: "allow" };
    }
    const ledger = options.getApprovalLedger?.();
    if (options.requireDurableLedger && !ledger) {
      return {
        kind: "deny",
        reason: "APPROVAL_LEDGER_UNAVAILABLE: durable approval ledger is required but unavailable"
      };
    }
    let paramsSha256;
    try {
      paramsSha256 = computeParamsSha256(target.params);
    } catch (err) {
      return {
        kind: "deny",
        reason: `INVALID_ARGS: ${err instanceof Error ? err.message : String(err)}`
      };
    }
    const currentFingerprint = computeCapabilityFingerprint(target.nodeId, cap);
    const callKey = resolveExecutionKey(execution, tenantId, target.nodeId, target.method, paramsSha256);
    const pinned = pinnedByCallKey.get(callKey);
    if (pinned) {
      pinnedByCallKey.delete(callKey);
      if (pinned.manifestFingerprint !== currentFingerprint) {
        return {
          kind: "deny",
          reason: `MANIFEST_FINGERPRINT_MISMATCH: capability "${target.nodeId}.${target.method}" mutated after approval`
        };
      }
      if (pinned.paramsSha256 !== paramsSha256) {
        return {
          kind: "deny",
          reason: "APPROVAL_PARAMS_MISMATCH: arguments changed after approval"
        };
      }
      if (ledger && pinned.ledgerApprovalId !== void 0) {
        try {
          const recOrPromise = ledger.getById(pinned.ledgerApprovalId);
          if (isPromiseLike2(recOrPromise)) {
            void recOrPromise.catch(() => {
            });
            return {
              kind: "deny",
              reason: "APPROVAL_LEDGER_UNAVAILABLE: sync tools.guard requires synchronous ApprovalLedgerPort.getById (fail-closed)"
            };
          }
          if (recOrPromise) {
            if (recOrPromise.state === "denied" || recOrPromise.state === "superseded" || recOrPromise.state === "expired") {
              return {
                kind: "deny",
                reason: `APPROVAL_${recOrPromise.state.toUpperCase()}: approval record is ${recOrPromise.state}`
              };
            }
          }
        } catch {
          return {
            kind: "deny",
            reason: "APPROVAL_LEDGER_UNAVAILABLE: durable approval ledger check failed"
          };
        }
      }
    } else {
      const capKey = `${tenantId}\0${target.nodeId}\0${target.method}`;
      const baseline = baselineFingerprints.get(capKey);
      if (baseline !== void 0 && baseline !== currentFingerprint) {
        return {
          kind: "deny",
          reason: `MANIFEST_FINGERPRINT_MISMATCH: capability "${target.nodeId}.${target.method}" drifted`
        };
      }
    }
    const estopStore = options.getEstopStore?.();
    if (estopStore) {
      try {
        for (const sc of [void 0, { tenantId }, { tenantId, nodeId: target.nodeId }]) {
          const latched = estopStore.isLatched(sc);
          if (isPromiseLike2(latched)) {
            void latched.catch(() => {
            });
            return {
              kind: "deny",
              reason: "ESTOP_LATCHED: sync tools.guard requires synchronous EstopStorePort.isLatched (fail-closed)"
            };
          }
          if (latched) {
            return { kind: "deny", reason: "ESTOP_LATCHED: device emergency stop is latched" };
          }
        }
      } catch {
        return { kind: "deny", reason: "ESTOP_LATCHED: durable E-Stop store check failed" };
      }
    }
    if (physicalSafety) {
      const decision = physicalSafety.evaluateSync(
        {
          phase: "post-lookup",
          principal: agentPrincipal,
          action: `rpc:${target.method}`,
          targetNodeId: target.nodeId,
          targetTenantId: tenantId,
          sideEffects,
          capability: cap,
          params: target.params
        },
        { recordRateLimit: false }
      );
      if (decision.kind === "deny") {
        return { kind: "deny", reason: decision.reason };
      }
    }
    return { kind: "allow" };
  };
  return {
    onPreExecute,
    onToolsGuard,
    clearPinnedState() {
      pinnedByCallKey.clear();
      baselineFingerprints.clear();
    }
  };
}
function attachDshPreExecuteHooks(host, options) {
  const hooks = createDshPreExecuteHooks(options);
  const disposers = [];
  if (typeof host.on === "function") {
    const off = host.on("tools/pre-execute", hooks.onPreExecute);
    if (typeof off === "function") disposers.push(off);
  }
  if (typeof host.tools?.guard === "function") {
    const off = host.tools.guard(hooks.onToolsGuard);
    if (typeof off === "function") disposers.push(off);
  }
  return () => {
    hooks.clearPinnedState();
    for (const fn of disposers) {
      try {
        fn();
      } catch {
      }
    }
  };
}

// src/iroh-pairing-store.ts
import { execFileSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
var HEX_64_RE = /^[0-9a-f]{64}$/i;
var DEFAULT_TICKET_TTL_MS = 6e4;
var MIN_TICKET_TTL_MS = 1e3;
var MAX_TICKET_TTL_MS = 3e5;
var MAX_PENDING_PAIRINGS = 64;
var MAX_CONSUMED_TOKENS = 256;
var cachedWinSid;
function resolvePairingWinSid() {
  if (process.platform !== "win32") return null;
  if (cachedWinSid !== void 0) return cachedWinSid;
  try {
    const out = execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5e3,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    const match = /"(S-\d-\d+(?:-\d+)+)"/.exec(out) ?? /(S-\d-\d+(?:-\d+)+)/.exec(out);
    cachedWinSid = match?.[1] ?? null;
  } catch {
    cachedWinSid = null;
  }
  return cachedWinSid;
}
function applyPairingOwnerAcl(targetPath, isDirectory) {
  if (process.platform === "win32") {
    const sid = resolvePairingWinSid();
    if (!sid) return;
    const grant = isDirectory ? `*${sid}:(OI)(CI)(F)` : `*${sid}:(F)`;
    try {
      execFileSync("icacls", [targetPath, "/inheritance:r", "/grant:r", grant], {
        windowsHide: true,
        timeout: 5e3,
        stdio: ["ignore", "ignore", "ignore"]
      });
    } catch {
    }
    return;
  }
  try {
    chmodSync(targetPath, isDirectory ? 448 : 384);
  } catch {
  }
}
function writeFileAtomicOwnerOnly(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 448 });
  applyPairingOwnerAcl(dir, true);
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  const fd = openSync(tmpPath, flags, 384);
  try {
    writeSync(fd, content, 0, "utf8");
  } finally {
    closeSync(fd);
  }
  applyPairingOwnerAcl(tmpPath, false);
  renameSync(tmpPath, filePath);
  applyPairingOwnerAcl(filePath, false);
}
function safeTokenEqual(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
function normalizePairingEndpointId(endpointId) {
  const norm = endpointId.trim().toLowerCase();
  if (!HEX_64_RE.test(norm)) {
    throw new Error("INVALID_ENDPOINT_ID: endpointId must be 64 hex chars (Ed25519 public key)");
  }
  return norm;
}
var IrohPairingStore = class {
  storeDir;
  peersFilePath;
  ticketFilePath;
  now;
  peers = /* @__PURE__ */ new Map();
  revocations = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  consumedTokens = /* @__PURE__ */ new Set();
  consumedOrder = [];
  activeTicket;
  constructor(options = {}) {
    const baseHome = options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), ".dsh");
    this.storeDir = resolve(options.storeDir ?? join(baseHome, "workbench-gateway"));
    this.peersFilePath = join(this.storeDir, "peers.json");
    this.ticketFilePath = join(this.storeDir, "pairing-ticket.json");
    this.now = options.now ?? (() => Date.now());
    this.loadFromDisk();
  }
  loadFromDisk() {
    if (!existsSync(this.peersFilePath)) return;
    let raw;
    try {
      raw = JSON.parse(readFileSync(this.peersFilePath, "utf8"));
    } catch (err) {
      throw new Error(
        `PAIRING_STORE_CORRUPT: failed to parse ${this.peersFilePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!raw || typeof raw !== "object" || raw.schemaVersion !== 1) {
      throw new Error(`PAIRING_STORE_CORRUPT: unsupported schema in ${this.peersFilePath}`);
    }
    const data = raw;
    if (data.revocations && typeof data.revocations === "object") {
      for (const [id, rec] of Object.entries(data.revocations)) {
        if (!HEX_64_RE.test(id) || !rec || typeof rec !== "object") continue;
        const norm = id.toLowerCase();
        this.revocations.set(norm, {
          endpointId: norm,
          revokedAtMs: typeof rec.revokedAtMs === "number" ? rec.revokedAtMs : 0,
          revokedBy: typeof rec.revokedBy === "string" ? rec.revokedBy : void 0,
          reason: typeof rec.reason === "string" ? rec.reason : void 0
        });
      }
    }
    if (data.peers && typeof data.peers === "object") {
      for (const [id, rec] of Object.entries(data.peers)) {
        if (!HEX_64_RE.test(id) || !rec || typeof rec !== "object") continue;
        const norm = id.toLowerCase();
        if (this.revocations.has(norm)) continue;
        this.peers.set(norm, {
          endpointId: norm,
          label: typeof rec.label === "string" ? rec.label : void 0,
          tenantId: typeof rec.tenantId === "string" ? rec.tenantId : void 0,
          allowedNodeIds: Array.isArray(rec.allowedNodeIds) ? rec.allowedNodeIds.filter((x) => typeof x === "string") : void 0,
          tunnelTargetPort: typeof rec.tunnelTargetPort === "number" && Number.isInteger(rec.tunnelTargetPort) ? rec.tunnelTargetPort : void 0,
          approvedAtMs: typeof rec.approvedAtMs === "number" ? rec.approvedAtMs : 0,
          approvedBy: typeof rec.approvedBy === "string" ? rec.approvedBy : void 0
        });
      }
    }
  }
  persist() {
    const payload = {
      schemaVersion: 1,
      updatedAtMs: this.now(),
      peers: Object.fromEntries(this.peers.entries()),
      revocations: Object.fromEntries(this.revocations.entries())
    };
    writeFileAtomicOwnerOnly(this.peersFilePath, `${JSON.stringify(payload, null, 2)}
`);
  }
  recordConsumedToken(token) {
    if (this.consumedTokens.has(token)) return;
    this.consumedTokens.add(token);
    this.consumedOrder.push(token);
    while (this.consumedOrder.length > MAX_CONSUMED_TOKENS) {
      const oldest = this.consumedOrder.shift();
      if (oldest) this.consumedTokens.delete(oldest);
    }
  }
  unlinkTicketFileSafe() {
    try {
      if (existsSync(this.ticketFilePath)) {
        unlinkSync(this.ticketFilePath);
      }
    } catch {
    }
  }
  listPeers() {
    return Array.from(this.peers.values()).map((p) => ({ ...p, allowedNodeIds: p.allowedNodeIds ? [...p.allowedNodeIds] : void 0 })).sort((a, b) => a.endpointId.localeCompare(b.endpointId));
  }
  listRevocations() {
    return Array.from(this.revocations.values()).map((r) => ({ ...r })).sort((a, b) => b.revokedAtMs - a.revokedAtMs);
  }
  listPendingPairings() {
    return Array.from(this.pending.values()).map((p) => ({ ...p })).sort((a, b) => b.receivedAtMs - a.receivedAtMs);
  }
  getPeer(endpointId) {
    const norm = endpointId.trim().toLowerCase();
    if (!HEX_64_RE.test(norm) || this.revocations.has(norm)) return void 0;
    const found = this.peers.get(norm);
    return found ? { ...found } : void 0;
  }
  isPeerAllowed(endpointId) {
    const norm = endpointId.trim().toLowerCase();
    return HEX_64_RE.test(norm) && this.peers.has(norm) && !this.revocations.has(norm);
  }
  isPeerRevoked(endpointId) {
    const norm = endpointId.trim().toLowerCase();
    return HEX_64_RE.test(norm) && this.revocations.has(norm);
  }
  isPairingWindowOpen() {
    if (!this.activeTicket) return false;
    if (this.now() >= this.activeTicket.expiresAtMs) {
      this.closePairingWindow();
      return false;
    }
    return true;
  }
  openPairingWindow(opts = {}) {
    const rawTtl = opts.ttlMs ?? DEFAULT_TICKET_TTL_MS;
    const ttlMs = Math.min(MAX_TICKET_TTL_MS, Math.max(MIN_TICKET_TTL_MS, Math.trunc(rawTtl)));
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + ttlMs;
    const ticketId = randomBytes(12).toString("hex");
    const token = randomBytes(24).toString("base64url");
    const fileRecord = {
      v: 1,
      ticketId,
      token,
      createdAtMs,
      expiresAtMs
    };
    writeFileAtomicOwnerOnly(this.ticketFilePath, `${JSON.stringify(fileRecord)}
`);
    const session = {
      ticketId,
      token,
      createdAtMs,
      expiresAtMs,
      ttlMs,
      ticketFilePath: this.ticketFilePath
    };
    this.activeTicket = session;
    return { ...session };
  }
  closePairingWindow() {
    this.activeTicket = void 0;
    this.unlinkTicketFileSafe();
  }
  /**
   * Reads the persisted single-use pairing ticket file and unlinks it immediately on first read.
   */
  readTicketFileOnce() {
    if (!existsSync(this.ticketFilePath)) return null;
    let raw;
    try {
      raw = readFileSync(this.ticketFilePath, "utf8");
    } finally {
      this.unlinkTicketFileSafe();
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed.v === 1 && typeof parsed.ticketId === "string" && typeof parsed.token === "string" && typeof parsed.createdAtMs === "number" && typeof parsed.expiresAtMs === "number") {
        return {
          ticketId: parsed.ticketId,
          token: parsed.token,
          createdAtMs: parsed.createdAtMs,
          expiresAtMs: parsed.expiresAtMs
        };
      }
      return null;
    } catch {
      return null;
    }
  }
  consumePairingTicket(providedToken) {
    const trimmed = providedToken.trim();
    if (!trimmed) {
      return { ok: false, code: "INVALID_PAIRING_TOKEN", message: "Pairing token must not be empty" };
    }
    if (this.consumedTokens.has(trimmed)) {
      return { ok: false, code: "TICKET_REPLAYED", message: "Pairing ticket has already been used" };
    }
    const diskRecord = this.readTicketFileOnce();
    const candidate = diskRecord ?? this.activeTicket;
    if (!candidate) {
      return { ok: false, code: "TICKET_EXPIRED", message: "No active pairing window" };
    }
    const nowMs = this.now();
    if (nowMs >= candidate.expiresAtMs) {
      this.activeTicket = void 0;
      return { ok: false, code: "TICKET_EXPIRED", message: "Pairing ticket has expired" };
    }
    if (!safeTokenEqual(candidate.token, trimmed)) {
      if (diskRecord && this.activeTicket && this.activeTicket.ticketId === diskRecord.ticketId) {
        writeFileAtomicOwnerOnly(
          this.ticketFilePath,
          `${JSON.stringify({ v: 1, ...diskRecord })}
`
        );
      }
      return { ok: false, code: "INVALID_PAIRING_TOKEN", message: "Invalid pairing token" };
    }
    this.activeTicket = void 0;
    this.unlinkTicketFileSafe();
    this.recordConsumedToken(trimmed);
    return { ok: true, ticketId: candidate.ticketId, expiresAtMs: candidate.expiresAtMs };
  }
  recordPendingPairing(endpointId, token, label) {
    let norm;
    try {
      norm = normalizePairingEndpointId(endpointId);
    } catch (err) {
      return {
        ok: false,
        code: "INVALID_ENDPOINT_ID",
        message: err instanceof Error ? err.message : String(err)
      };
    }
    if (this.revocations.has(norm)) {
      return {
        ok: false,
        code: "PEER_REVOKED",
        message: "Peer is revoked by tombstone and cannot pair silently"
      };
    }
    const consumed = this.consumePairingTicket(token);
    if (!consumed.ok) return consumed;
    const cleanedLabel = label?.trim().slice(0, 64) || void 0;
    const entry = {
      endpointId: norm,
      label: cleanedLabel,
      receivedAtMs: this.now(),
      ticketId: consumed.ticketId
    };
    if (this.pending.size >= MAX_PENDING_PAIRINGS && !this.pending.has(norm)) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey) this.pending.delete(oldestKey);
    }
    this.pending.set(norm, entry);
    return { ok: true, pending: { ...entry } };
  }
  approvePeer(endpointId, opts = {}) {
    const norm = normalizePairingEndpointId(endpointId);
    if (this.revocations.has(norm) && !opts.allowReapproveRevoked) {
      throw new Error(
        `PEER_REVOKED: peer ${norm} is blocked by revocation tombstone (pass allowReapproveRevoked: true to override explicitly)`
      );
    }
    if (opts.tunnelTargetPort !== void 0 && (!Number.isInteger(opts.tunnelTargetPort) || opts.tunnelTargetPort < 1 || opts.tunnelTargetPort > 65535)) {
      throw new Error(`INVALID_TUNNEL_PORT: invalid port ${String(opts.tunnelTargetPort)}`);
    }
    const pendingEntry = this.pending.get(norm);
    this.revocations.delete(norm);
    this.pending.delete(norm);
    const record = {
      endpointId: norm,
      label: opts.label?.trim().slice(0, 64) || pendingEntry?.label,
      tenantId: opts.tenantId?.trim() || void 0,
      allowedNodeIds: opts.allowedNodeIds ? [...opts.allowedNodeIds] : void 0,
      tunnelTargetPort: opts.tunnelTargetPort,
      approvedAtMs: this.now(),
      approvedBy: opts.approvedBy ?? "owner"
    };
    this.peers.set(norm, record);
    this.persist();
    return { ...record };
  }
  revokePeer(endpointId, opts = {}) {
    const norm = normalizePairingEndpointId(endpointId);
    this.peers.delete(norm);
    this.pending.delete(norm);
    const tombstone = {
      endpointId: norm,
      revokedAtMs: this.now(),
      revokedBy: opts.revokedBy ?? "owner",
      reason: opts.reason?.trim().slice(0, 120) || "revoked-by-owner"
    };
    this.revocations.set(norm, tombstone);
    this.persist();
    return { ...tombstone };
  }
};

// src/http-pairing-routes.ts
var MAX_JSON_BODY_BYTES = 16 * 1024;
var PAIRING_ALPN = "workbench/pair/v1";
function writeJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(body));
}
async function readJsonBody(req) {
  if (req.readableEnded || typeof req.on !== "function") {
    return { ok: true, data: {} };
  }
  const chunks = [];
  let total = 0;
  return new Promise((resolve4) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve4(val);
    };
    req.on("data", (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        finish({
          ok: false,
          status: 413,
          code: "BODY_TOO_LARGE",
          message: `Request body exceeds ${MAX_JSON_BODY_BYTES} bytes`
        });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({
            ok: false,
            status: 400,
            code: "INVALID_BODY",
            message: "JSON body must be an object"
          });
          return;
        }
        finish({ ok: true, data: parsed });
      } catch {
        finish({
          ok: false,
          status: 400,
          code: "INVALID_JSON",
          message: "Malformed JSON body"
        });
      }
    });
    req.on("error", () => {
      finish({
        ok: false,
        status: 400,
        code: "READ_ERROR",
        message: "Failed to read request body"
      });
    });
  });
}
function resolveConn(connection) {
  return typeof connection === "function" ? connection() : connection;
}
function registerIrohPairingRoutes(options) {
  const { webServer, store, irohController } = options;
  const admit = options.admitOwner ?? admitOwnerRequest;
  const disposePeers = webServer.register({
    kind: "exact",
    path: "/api/workbench-gateway/iroh/peers",
    auth: "required",
    handler: async (req, res, peer) => {
      if (!await admit(resolveConn(options.connection), req, res, peer)) return;
      if (req.method && req.method.toUpperCase() !== "GET") {
        writeJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", error: "Expected GET" });
        return;
      }
      const pendingMap = /* @__PURE__ */ new Map();
      for (const item of store.listPendingPairings()) {
        pendingMap.set(item.endpointId, item);
      }
      if (irohController?.listPendingPairings) {
        const livePending = await irohController.listPendingPairings();
        for (const item of livePending) {
          const norm = item.endpointId.trim().toLowerCase();
          if (!store.isPeerRevoked(norm) && !pendingMap.has(norm)) {
            pendingMap.set(norm, {
              endpointId: norm,
              label: item.label,
              receivedAtMs: item.receivedAtMs,
              ticketId: "live-alpn"
            });
          }
        }
      }
      const status = irohController?.getStatus?.();
      writeJson(res, 200, {
        ok: true,
        endpointId: status?.endpointId ?? null,
        pairingWindowOpen: store.isPairingWindowOpen(),
        peers: store.listPeers(),
        pendingPairings: Array.from(pendingMap.values()),
        revocations: store.listRevocations()
      });
    }
  });
  const disposeOpen = webServer.register({
    kind: "exact",
    path: "/api/workbench-gateway/iroh/pairing/open",
    auth: "required",
    handler: async (req, res, peer) => {
      if (!await admit(resolveConn(options.connection), req, res, peer)) return;
      if (req.method && req.method.toUpperCase() !== "POST") {
        writeJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", error: "Expected POST" });
        return;
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.message });
        return;
      }
      const ttlMs = typeof parsed.data.ttlMs === "number" && Number.isFinite(parsed.data.ttlMs) ? parsed.data.ttlMs : void 0;
      const session = store.openPairingWindow({ ttlMs });
      let pairingTicket;
      if (irohController?.openPairingWindow) {
        try {
          pairingTicket = await irohController.openPairingWindow(session.token, session.ttlMs);
        } catch (err) {
          store.closePairingWindow();
          writeJson(res, 503, {
            ok: false,
            code: "IROH_UNAVAILABLE",
            error: err instanceof Error ? err.message : String(err)
          });
          return;
        }
      }
      writeJson(res, 200, {
        ok: true,
        alpn: PAIRING_ALPN,
        ticketId: session.ticketId,
        token: session.token,
        pairingTicket: pairingTicket ?? null,
        createdAtMs: session.createdAtMs,
        expiresAtMs: session.expiresAtMs,
        ttlMs: session.ttlMs
      });
    }
  });
  const disposeApprove = webServer.register({
    kind: "exact",
    path: "/api/workbench-gateway/iroh/peers/approve",
    auth: "required",
    handler: async (req, res, peer) => {
      if (!await admit(resolveConn(options.connection), req, res, peer)) return;
      if (req.method && req.method.toUpperCase() !== "POST") {
        writeJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", error: "Expected POST" });
        return;
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.message });
        return;
      }
      const rawId = typeof parsed.data.endpointId === "string" ? parsed.data.endpointId : "";
      let normId;
      try {
        normId = normalizePairingEndpointId(rawId);
      } catch (err) {
        writeJson(res, 400, {
          ok: false,
          code: "INVALID_ENDPOINT_ID",
          error: err instanceof Error ? err.message : String(err)
        });
        return;
      }
      const allowReapproveRevoked = parsed.data.allowReapproveRevoked === true;
      if (store.isPeerRevoked(normId) && !allowReapproveRevoked) {
        writeJson(res, 403, {
          ok: false,
          code: "PEER_REVOKED",
          error: "Peer is blocked by a persisted revocation tombstone"
        });
        return;
      }
      if (parsed.data.label !== void 0 && typeof parsed.data.label !== "string") {
        writeJson(res, 400, {
          ok: false,
          code: "INVALID_LABEL",
          error: "label must be a string"
        });
        return;
      }
      const label = parsed.data.label;
      if (parsed.data.tenantId !== void 0 && (typeof parsed.data.tenantId !== "string" || parsed.data.tenantId.trim().length === 0)) {
        writeJson(res, 400, {
          ok: false,
          code: "INVALID_TENANT_ID",
          error: "tenantId must be a non-empty string"
        });
        return;
      }
      const tenantId = typeof parsed.data.tenantId === "string" ? parsed.data.tenantId.trim() : void 0;
      if (parsed.data.allowedNodeIds !== void 0 && (!Array.isArray(parsed.data.allowedNodeIds) || !parsed.data.allowedNodeIds.every((x) => typeof x === "string" && x.trim().length > 0))) {
        writeJson(res, 400, {
          ok: false,
          code: "INVALID_ALLOWED_NODE_IDS",
          error: "allowedNodeIds must be an array of non-empty strings"
        });
        return;
      }
      const allowedNodeIds = Array.isArray(parsed.data.allowedNodeIds) ? parsed.data.allowedNodeIds.map((x) => x.trim()) : void 0;
      if (parsed.data.tunnelTargetPort !== void 0 && (typeof parsed.data.tunnelTargetPort !== "number" || !Number.isInteger(parsed.data.tunnelTargetPort) || parsed.data.tunnelTargetPort < 1 || parsed.data.tunnelTargetPort > 65535)) {
        writeJson(res, 400, {
          ok: false,
          code: "INVALID_TUNNEL_PORT",
          error: `tunnelTargetPort must be an integer in 1..65535, got ${String(parsed.data.tunnelTargetPort)}`
        });
        return;
      }
      const tunnelTargetPort = typeof parsed.data.tunnelTargetPort === "number" ? parsed.data.tunnelTargetPort : void 0;
      let allowedOnController = false;
      if (irohController) {
        try {
          await irohController.allowPeer(
            normId,
            tenantId ? { tenantId, allowedNodeIds, tunnelTargetPort } : void 0
          );
          allowedOnController = true;
        } catch (err) {
          writeJson(res, 502, {
            ok: false,
            code: "IROH_ALLOW_FAILED",
            error: err instanceof Error ? err.message : String(err)
          });
          return;
        }
      }
      try {
        const record = store.approvePeer(normId, {
          label,
          tenantId,
          allowedNodeIds,
          tunnelTargetPort,
          allowReapproveRevoked
        });
        writeJson(res, 200, { ok: true, peer: record });
      } catch (err) {
        if (allowedOnController && irohController) {
          await irohController.revokePeer(normId).catch(() => {
          });
        }
        writeJson(res, 400, {
          ok: false,
          code: "APPROVE_FAILED",
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  });
  const disposeRevoke = webServer.register({
    kind: "exact",
    path: "/api/workbench-gateway/iroh/peers/revoke",
    auth: "required",
    handler: async (req, res, peer) => {
      if (!await admit(resolveConn(options.connection), req, res, peer)) return;
      if (req.method && req.method.toUpperCase() !== "POST") {
        writeJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", error: "Expected POST" });
        return;
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        writeJson(res, parsed.status, { ok: false, code: parsed.code, error: parsed.message });
        return;
      }
      const rawId = typeof parsed.data.endpointId === "string" ? parsed.data.endpointId : "";
      let normId;
      try {
        normId = normalizePairingEndpointId(rawId);
      } catch (err) {
        writeJson(res, 400, {
          ok: false,
          code: "INVALID_ENDPOINT_ID",
          error: err instanceof Error ? err.message : String(err)
        });
        return;
      }
      const reason = typeof parsed.data.reason === "string" ? parsed.data.reason : void 0;
      const revocation = store.revokePeer(normId, { reason });
      if (irohController) {
        await irohController.revokePeer(normId).catch(() => {
        });
      }
      writeJson(res, 200, { ok: true, revocation });
    }
  });
  return () => {
    disposePeers();
    disposeOpen();
    disposeApprove();
    disposeRevoke();
  };
}

// src/iroh-gateway.ts
import { existsSync as existsSync3, readFileSync as readFileSync3, realpathSync as realpathSync2 } from "node:fs";
import { dirname as dirname3, parse, resolve as resolve3 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// src/tenant-web-manager.ts
import { execFile, spawn } from "node:child_process";
import { existsSync as existsSync2, lstatSync, mkdirSync as mkdirSync2, readdirSync, readFileSync as readFileSync2, realpathSync, rmSync, unlinkSync as unlinkSync2 } from "node:fs";
import { delimiter, dirname as dirname2, isAbsolute, resolve as resolve2, sep } from "node:path";
var TENANT_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
var READY_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})(\/[^\s"'<>]*)?/i;
var READY_URL_COMPLETE_PARTIAL_RE = /(https?:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})(\/[^\s"'<>]*)?)(?=\s)/i;
var DEFAULT_STARTUP_TIMEOUT_MS = 2e4;
var MAX_STREAM_BUFFER_CHARS = 64 * 1024;
var MINIMAL_HOST_ENV_ALLOWLIST = /* @__PURE__ */ new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "NODE_ENV",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI"
]);
function validateTenantIdSegment(tenantId) {
  const trimmed = tenantId.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || !TENANT_SEGMENT_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(
      `INVALID_TENANT_ID: "${tenantId}" must match ${TENANT_SEGMENT_RE.source} without ".."`
    );
  }
  return trimmed;
}
function validatePortRange(port, allowZero) {
  if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) {
    throw new Error(
      `INVALID_TUNNEL_PORT: port must be an integer in ${allowZero ? "0" : "1"}..65535, got ${port}`
    );
  }
  return port;
}
function assertSafeExtraArgs(extraArgs) {
  for (const arg of extraArgs) {
    if (arg === "--host" || arg.startsWith("--host=") || arg === "-H" || arg === "--no-open" || arg === "--port" || arg.startsWith("--port=")) {
      throw new Error(
        `UNSAFE_TENANT_WEB_ARG: "${arg}" cannot be overridden in extraArgs (use config.port / loopback-only binding)`
      );
    }
  }
}
function parseDshCmdShim(cmdContent, cmdDir) {
  const normalizedDir = cmdDir.endsWith(sep) ? cmdDir : `${cmdDir}${sep}`;
  const expandDp0 = (raw) => resolve2(raw.replace(/%~dp0/gi, normalizedDir));
  const exposeMatch = cmdContent.match(
    /"([^"]+\.exe)"\s+--expose-internals\s+"([^"]+\.js)"/i
  );
  if (exposeMatch?.[1] && exposeMatch[2]) {
    const env = {};
    if (/ELECTRON_RUN_AS_NODE=1/i.test(cmdContent)) {
      env.ELECTRON_RUN_AS_NODE = "1";
    }
    return {
      command: expandDp0(exposeMatch[1]),
      argsPrefix: ["--expose-internals", expandDp0(exposeMatch[2])],
      env: Object.keys(env).length > 0 ? env : void 0
    };
  }
  const plainMatch = cmdContent.match(/"([^"]+\.exe)"\s+"([^"]+\.js)"/i);
  if (plainMatch?.[1] && plainMatch[2]) {
    const env = {};
    if (/ELECTRON_RUN_AS_NODE=1/i.test(cmdContent)) {
      env.ELECTRON_RUN_AS_NODE = "1";
    }
    return {
      command: expandDp0(plainMatch[1]),
      argsPrefix: [expandDp0(plainMatch[2])],
      env: Object.keys(env).length > 0 ? env : void 0
    };
  }
  throw new Error("DSH_SHIM_PARSE_FAILED: unable to locate runtime executable and cli.js in dsh.cmd");
}
function resolveDshCommand() {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const candidates = process.platform === "win32" ? ["dsh.cmd", "dsh.bat", "dsh"] : ["dsh"];
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = resolve2(dir, file);
      if (!existsSync2(full)) continue;
      if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
        const content = readFileSync2(full, "utf8");
        return parseDshCmdShim(content, dirname2(full));
      }
      return { command: full, argsPrefix: [] };
    }
  }
  throw new Error("DSH_CLI_NOT_FOUND: could not locate dsh executable on PATH");
}
async function killProcessTree(pid, child) {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    const taskkillFailed = await new Promise((done) => {
      execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 5e3 },
        (err) => done(Boolean(err))
      );
    });
    if (taskkillFailed && child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise((done) => {
        const timer = setTimeout(done, 1e3);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          done();
        });
      });
    }
    return;
  }
  const sendPosixSignal = (signal) => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
  };
  if (!sendPosixSignal("SIGTERM")) {
    return;
  }
  await new Promise((done) => {
    const timer = setTimeout(() => {
      sendPosixSignal("SIGKILL");
      done();
    }, 1500);
    timer.unref?.();
    if (child) {
      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
    } else {
      done();
    }
  });
}
function cleanupDirectorySafe(dirPath) {
  if (!existsSync2(dirPath)) return;
  let stat;
  try {
    stat = lstatSync(dirPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    unlinkSync2(dirPath);
    return;
  }
  if (!stat.isDirectory()) {
    rmSync(dirPath, { force: true });
    return;
  }
  for (const entry of readdirSync(dirPath)) {
    const childPath = resolve2(dirPath, entry);
    try {
      const childStat = lstatSync(childPath);
      if (childStat.isSymbolicLink()) {
        unlinkSync2(childPath);
      } else if (childStat.isDirectory()) {
        cleanupDirectorySafe(childPath);
      } else {
        rmSync(childPath, { force: true });
      }
    } catch {
    }
  }
  rmSync(dirPath, { recursive: true, force: true });
}
function isSubPath(parentDir, candidatePath) {
  const normParent = parentDir.toLowerCase();
  const normChild = candidatePath.toLowerCase();
  if (normChild === normParent) return false;
  const withSep = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`;
  return normChild.startsWith(withSep);
}
function buildMinimalEnvWhitelist(dshHome, spec, extraEnv, baseEnv = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === void 0) continue;
    if (!MINIMAL_HOST_ENV_ALLOWLIST.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (k.toUpperCase() === "DSH_HOME") continue;
      env[k] = v;
    }
  }
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      if (k.toUpperCase() === "DSH_HOME") continue;
      env[k] = v;
    }
  }
  env.DSH_HOME = dshHome;
  return env;
}
function toPublicStatus(status) {
  const out = {
    tenantId: status.tenantId,
    host: status.host,
    port: status.port,
    state: status.state
  };
  if (status.pid !== void 0) out.pid = status.pid;
  if (status.error !== void 0) out.error = status.error;
  return out;
}
function capTailBuffer(buf) {
  return buf.length > MAX_STREAM_BUFFER_CHARS ? buf.slice(-MAX_STREAM_BUFFER_CHARS) : buf;
}
var TenantWebManager = class {
  baseHomeDir;
  dshCommand;
  startupTimeoutMs;
  instances = /* @__PURE__ */ new Map();
  usedHomes = /* @__PURE__ */ new Map();
  constructor(options) {
    if (!options.baseHomeDir?.trim()) {
      throw new Error("INVALID_BASE_HOME_DIR: baseHomeDir must be non-empty");
    }
    this.baseHomeDir = resolve2(options.baseHomeDir);
    this.dshCommand = options.dshCommand;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  }
  resolveTenantHome(tenantId, explicitHome) {
    if (explicitHome !== void 0) {
      const absHome = resolve2(explicitHome);
      mkdirSync2(absHome, { recursive: true });
      const realHome = realpathSync(absHome);
      this.assertUniqueHome(tenantId, realHome);
      return realHome;
    }
    mkdirSync2(this.baseHomeDir, { recursive: true });
    const realBase = realpathSync(this.baseHomeDir);
    const candidate = resolve2(realBase, tenantId);
    mkdirSync2(candidate, { recursive: true });
    const realCandidate = realpathSync(candidate);
    if (!isSubPath(realBase, realCandidate)) {
      throw new Error(
        `TENANT_HOME_ESCAPE: resolved DSH_HOME "${realCandidate}" escapes baseHomeDir "${realBase}"`
      );
    }
    this.assertUniqueHome(tenantId, realCandidate);
    return realCandidate;
  }
  assertUniqueHome(tenantId, realHome) {
    const key = realHome.toLowerCase();
    const existingOwner = this.usedHomes.get(key);
    if (existingOwner && existingOwner !== tenantId) {
      throw new Error(
        `DUPLICATE_TENANT_DSH_HOME: "${realHome}" is already assigned to tenant "${existingOwner}"`
      );
    }
    this.usedHomes.set(key, tenantId);
  }
  async startTenant(cfg) {
    const tenantId = validateTenantIdSegment(cfg.tenantId);
    const existing = this.instances.get(tenantId);
    if (existing?.status.state === "running") {
      return { ...existing.status };
    }
    if (existing?.startPromise) {
      return existing.startPromise;
    }
    const requestedPort = validatePortRange(cfg.port ?? 0, true);
    const extraArgs = cfg.extraArgs ?? [];
    assertSafeExtraArgs(extraArgs);
    const dshHome = this.resolveTenantHome(tenantId, cfg.dshHome);
    const spec = this.dshCommand ?? resolveDshCommand();
    if (!isAbsolute(spec.command) && !spec.command.includes(sep)) {
    }
    const args = [
      ...spec.argsPrefix,
      "web",
      "--no-open",
      "--host",
      "127.0.0.1",
      "--port",
      String(requestedPort)
    ];
    const effectiveTrustedHosts = cfg.trustedHosts !== void 0 ? cfg.trustedHosts : ["iroh-tunnel.invalid"];
    for (const host of effectiveTrustedHosts) {
      const trimmed = host.trim();
      if (trimmed) {
        args.push("--trusted-host", trimmed);
      }
    }
    args.push(...extraArgs);
    const entry = {
      status: {
        tenantId,
        dshHome,
        host: "127.0.0.1",
        port: requestedPort,
        state: "starting"
      },
      aborted: false
    };
    this.instances.set(tenantId, entry);
    const startupTimeout = cfg.readyTimeoutMs ?? this.startupTimeoutMs;
    const run = (async () => {
      let child;
      try {
        if (entry.aborted) {
          throw new Error(`TENANT_WEB_STOPPED: tenant "${tenantId}" was stopped before spawn`);
        }
        child = spawn(spec.command, args, {
          cwd: dshHome,
          env: buildMinimalEnvWhitelist(dshHome, spec, cfg.env),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32"
        });
        entry.child = child;
        entry.status.pid = child.pid;
        if (entry.aborted) {
          throw new Error(`TENANT_WEB_STOPPED: tenant "${tenantId}" was stopped during startup`);
        }
        const ready = await new Promise(
          (resolveReady, rejectReady) => {
            let settled = false;
            let stdoutBuf = "";
            let stderrBuf = "";
            let stderrTail = "";
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              rejectReady(
                new Error(
                  `TENANT_WEB_START_TIMEOUT: tenant "${tenantId}" did not report ready URL within ${startupTimeout}ms${stderrTail ? ` (${stderrTail.slice(-300)})` : ""}`
                )
              );
            }, startupTimeout);
            timer.unref?.();
            entry.abortStart = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              rejectReady(
                new Error(`TENANT_WEB_STOPPED: tenant "${tenantId}" stopped during startup`)
              );
            };
            const resolveFromMatch = (fullUrl, portStr) => {
              const actualPort = Number.parseInt(portStr, 10);
              if (!Number.isInteger(actualPort) || actualPort < 1 || actualPort > 65535) return;
              if (requestedPort > 0 && actualPort !== requestedPort) {
                settled = true;
                clearTimeout(timer);
                rejectReady(
                  new Error(
                    `TENANT_WEB_PORT_MISMATCH: expected ${requestedPort}, got ${actualPort}`
                  )
                );
                return;
              }
              let token;
              try {
                const parsed = new URL(fullUrl);
                token = parsed.searchParams.get("token") ?? void 0;
              } catch {
              }
              settled = true;
              clearTimeout(timer);
              resolveReady({ port: actualPort, url: fullUrl, token });
            };
            const checkCompleteLine = (line) => {
              if (settled) return;
              const match = line.match(READY_URL_RE);
              if (match?.[0] && match[1]) {
                resolveFromMatch(match[0], match[1]);
              }
            };
            const checkPartialLine = (partial) => {
              if (settled) return;
              const match = partial.match(READY_URL_COMPLETE_PARTIAL_RE);
              if (match?.[1] && match[2]) {
                resolveFromMatch(match[1], match[2]);
              }
            };
            const consumeChunk = (chunk, isStderr) => {
              if (settled) return;
              const text = chunk.toString("utf8");
              if (isStderr) {
                stderrTail = (stderrTail + text).slice(-1e3);
                stderrBuf = capTailBuffer(stderrBuf + text);
                const lines = stderrBuf.split(/\r?\n/);
                stderrBuf = capTailBuffer(lines.pop() ?? "");
                for (const line of lines) checkCompleteLine(line);
                if (stderrBuf) checkPartialLine(stderrBuf);
              } else {
                stdoutBuf = capTailBuffer(stdoutBuf + text);
                const lines = stdoutBuf.split(/\r?\n/);
                stdoutBuf = capTailBuffer(lines.pop() ?? "");
                for (const line of lines) checkCompleteLine(line);
                if (stdoutBuf) checkPartialLine(stdoutBuf);
              }
            };
            child.stdout?.on("data", (buf) => consumeChunk(buf, false));
            child.stderr?.on("data", (buf) => consumeChunk(buf, true));
            child.once("error", (err) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              rejectReady(err);
            });
            child.once("exit", (code, signal) => {
              if (entry.child === child) {
                entry.child = void 0;
                if (entry.status.state === "running") {
                  entry.status.state = "stopped";
                }
              }
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              rejectReady(
                new Error(
                  `TENANT_WEB_EXITED: tenant "${tenantId}" exited early (code=${String(code)}, signal=${String(signal)})${stderrTail ? ` ${stderrTail.slice(-300)}` : ""}`
                )
              );
            });
          }
        );
        if (entry.aborted) {
          throw new Error(`TENANT_WEB_STOPPED: tenant "${tenantId}" stopped before ready transition`);
        }
        entry.status.port = ready.port;
        entry.status.url = ready.url;
        entry.status.token = ready.token;
        entry.status.state = "running";
        return { ...entry.status };
      } catch (err) {
        entry.status.state = entry.aborted ? "stopped" : "error";
        entry.status.error = err instanceof Error ? err.message : String(err);
        if (child?.pid) {
          await killProcessTree(child.pid, child);
        }
        entry.child = void 0;
        throw err;
      } finally {
        entry.abortStart = void 0;
      }
    })();
    entry.startPromise = run;
    try {
      return await run;
    } finally {
      if (entry.startPromise === run) {
        entry.startPromise = void 0;
      }
    }
  }
  getTenantStatus(tenantId) {
    const entry = this.instances.get(tenantId);
    return entry ? { ...entry.status } : void 0;
  }
  getTenantPort(tenantId) {
    const entry = this.instances.get(tenantId);
    if (!entry || entry.status.state !== "running") return void 0;
    return entry.status.port;
  }
  listPublicStatuses() {
    return Array.from(this.instances.values()).map((entry) => toPublicStatus(entry.status));
  }
  async stopTenant(tenantId) {
    const entry = this.instances.get(tenantId);
    if (!entry) return;
    entry.aborted = true;
    const inflightStart = entry.startPromise;
    inflightStart?.catch(() => {
    });
    entry.abortStart?.();
    this.instances.delete(tenantId);
    this.usedHomes.delete(entry.status.dshHome.toLowerCase());
    const child = entry.child;
    entry.child = void 0;
    if (child?.pid) {
      await killProcessTree(child.pid, child);
    }
    if (inflightStart) {
      await inflightStart.catch(() => {
      });
    }
    entry.status.state = "stopped";
    entry.status.token = void 0;
  }
  async stopAll() {
    const ids = Array.from(this.instances.keys());
    await Promise.all(ids.map((id) => this.stopTenant(id)));
  }
};

// src/iroh-gateway.ts
var IROH_TRANSPORT_PKG = "@workbench/transport-iroh";
function isTargetModuleNotFoundError(err, pkgName) {
  if (!err || typeof err !== "object") return false;
  const code = err.code;
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") return false;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes(pkgName);
}
function extractExportTarget(val) {
  if (typeof val === "string") return val;
  if (!val || typeof val !== "object") return void 0;
  const obj = val;
  for (const key of ["import", "node", "default"]) {
    if (key in obj) {
      const found = extractExportTarget(obj[key]);
      if (found) return found;
    }
  }
  return void 0;
}
function resolvePackageEsmEntry(pkgDir) {
  const pkgJsonPath = resolve3(pkgDir, "package.json");
  if (!existsSync3(pkgJsonPath)) return void 0;
  try {
    const pkg = JSON.parse(readFileSync3(pkgJsonPath, "utf8"));
    let rel;
    if (typeof pkg.exports === "string") {
      rel = pkg.exports;
    } else if (pkg.exports && typeof pkg.exports === "object") {
      rel = extractExportTarget("." in pkg.exports ? pkg.exports["."] : pkg.exports);
    }
    if (!rel && typeof pkg.main === "string") {
      rel = pkg.main;
    }
    const candidate = resolve3(pkgDir, rel ?? "./dist/index.js");
    return existsSync3(candidate) ? candidate : void 0;
  } catch {
    return void 0;
  }
}
function findRealpathFallbackEntry() {
  let realEntry;
  try {
    realEntry = realpathSync2(fileURLToPath(import.meta.url));
  } catch {
    return void 0;
  }
  let dir = dirname3(realEntry);
  const root = parse(dir).root;
  while (true) {
    const nmPkgDir = resolve3(dir, "node_modules", "@workbench", "transport-iroh");
    const entry = resolvePackageEsmEntry(nmPkgDir);
    if (entry) return entry;
    if (dir === root) break;
    const parent = dirname3(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const siblingPkgDir = resolve3(dirname3(realEntry), "..", "..", "transport-iroh");
  return resolvePackageEsmEntry(siblingPkgDir);
}
async function loadIrohTransportModule() {
  try {
    return await import(IROH_TRANSPORT_PKG);
  } catch (primaryErr) {
    if (!isTargetModuleNotFoundError(primaryErr, IROH_TRANSPORT_PKG)) {
      throw primaryErr;
    }
    const fallbackEntry = findRealpathFallbackEntry();
    if (fallbackEntry) {
      return await import(pathToFileURL(fallbackEntry).href);
    }
    const detail = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    throw new Error(
      `Failed to resolve optional transport "${IROH_TRANSPORT_PKG}". Ensure @workbench/transport-iroh is installed and built: ${detail}`
    );
  }
}
function normalizeEndpointId(endpointId) {
  return endpointId.trim().toLowerCase();
}
function validateTunnelTargetPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`INVALID_TUNNEL_PORT: port must be an integer in 1..65535, got ${port}`);
  }
  return port;
}
var IrohGatewayBridge = class {
  bus;
  config;
  multiTenantEnabled;
  peerTenantsMap = /* @__PURE__ */ new Map();
  pairingStore;
  tenantWebManager;
  endpoint;
  unsubChannel;
  injectedEndpoint;
  lastError;
  startPromise;
  lifecycleEpoch = 0;
  constructor(bus, config = {}, injectedEndpoint, pairingStore) {
    this.bus = bus;
    this.config = config;
    this.injectedEndpoint = injectedEndpoint;
    this.pairingStore = pairingStore ?? config.pairingStore;
    this.multiTenantEnabled = config.peerTenants !== void 0;
    if (config.peerTenants) {
      for (const [peerId, binding] of Object.entries(config.peerTenants)) {
        const norm = normalizeEndpointId(peerId);
        if (norm) {
          if (binding.tunnelTargetPort !== void 0) {
            validateTunnelTargetPort(binding.tunnelTargetPort);
          }
          this.peerTenantsMap.set(norm, { ...binding });
        }
      }
      this.assertNoCrossTenantPortCollisions();
    }
  }
  assertNoCrossTenantPortCollisions(candidatePeerId, candidateBinding) {
    const portOwners = /* @__PURE__ */ new Map();
    for (const [peerId, binding] of this.peerTenantsMap.entries()) {
      if (candidatePeerId && peerId === candidatePeerId) continue;
      if (binding.tunnelTargetPort === void 0) continue;
      const existing = portOwners.get(binding.tunnelTargetPort);
      if (existing && existing !== binding.tenantId) {
        throw new Error(
          `DUPLICATE_TENANT_TUNNEL_PORT: port ${binding.tunnelTargetPort} cannot be shared between tenants "${existing}" and "${binding.tenantId}"`
        );
      }
      portOwners.set(binding.tunnelTargetPort, binding.tenantId);
    }
    if (candidateBinding?.tunnelTargetPort !== void 0) {
      const existing = portOwners.get(candidateBinding.tunnelTargetPort);
      if (existing && existing !== candidateBinding.tenantId) {
        throw new Error(
          `DUPLICATE_TENANT_TUNNEL_PORT: port ${candidateBinding.tunnelTargetPort} cannot be shared between tenants "${existing}" and "${candidateBinding.tenantId}"`
        );
      }
    }
  }
  getTenantWebManager() {
    return this.tenantWebManager;
  }
  getPairingStore() {
    return this.pairingStore;
  }
  getPeerTunnelTargetPort(endpointId) {
    return this.peerTenantsMap.get(normalizeEndpointId(endpointId))?.tunnelTargetPort;
  }
  getStatus() {
    const tenantWeb = this.tenantWebManager?.listPublicStatuses();
    if (!this.endpoint) {
      const base = { enabled: Boolean(this.config.enabled) };
      if (this.lastError !== void 0) base.error = this.lastError;
      if (tenantWeb && tenantWeb.length > 0) base.tenantWeb = tenantWeb;
      return base;
    }
    const status = {
      enabled: true,
      endpointId: this.endpoint.endpointId,
      ticket: this.endpoint.ticket
    };
    if (this.endpoint.tunnelTicket !== void 0) {
      status.tunnelTicket = this.endpoint.tunnelTicket;
    }
    if (tenantWeb && tenantWeb.length > 0) {
      status.tenantWeb = tenantWeb;
    }
    return status;
  }
  async ensureTenantWebInstances() {
    const cfg = this.config.tenantWeb;
    if (!cfg?.enabled) return;
    const manager = new TenantWebManager({
      baseHomeDir: cfg.baseHomeDir,
      dshCommand: cfg.dshCommand,
      startupTimeoutMs: cfg.startupTimeoutMs
    });
    this.tenantWebManager = manager;
    const tenantIds = new Set(Object.keys(cfg.tenants ?? {}));
    for (const binding of this.peerTenantsMap.values()) {
      tenantIds.add(binding.tenantId);
    }
    for (const tenantId of tenantIds) {
      const tenantCfg = cfg.tenants?.[tenantId] ?? {};
      const pinnedPort = Array.from(this.peerTenantsMap.values()).find(
        (b) => b.tenantId === tenantId && b.tunnelTargetPort !== void 0
      )?.tunnelTargetPort;
      const started = await manager.startTenant({
        ...tenantCfg,
        tenantId,
        port: tenantCfg.port ?? pinnedPort ?? 0
      });
      for (const [peerId, binding] of this.peerTenantsMap.entries()) {
        if (binding.tenantId === tenantId && binding.tunnelTargetPort === void 0) {
          this.peerTenantsMap.set(peerId, { ...binding, tunnelTargetPort: started.port });
        }
      }
    }
    this.assertNoCrossTenantPortCollisions();
  }
  collectPeerTunnelTargets() {
    const out = {};
    let count = 0;
    for (const [peerId, binding] of this.peerTenantsMap.entries()) {
      if (binding.tunnelTargetPort !== void 0) {
        out[peerId] = binding.tunnelTargetPort;
        count += 1;
      }
    }
    return count > 0 ? out : void 0;
  }
  hydrateFromPairingStore() {
    const revokedSet = /* @__PURE__ */ new Set();
    const persistedPeerIds = [];
    if (this.pairingStore) {
      for (const tomb of this.pairingStore.listRevocations()) {
        const norm = normalizeEndpointId(tomb.endpointId);
        if (!norm) continue;
        revokedSet.add(norm);
        this.peerTenantsMap.delete(norm);
      }
      for (const rec of this.pairingStore.listPeers()) {
        const norm = normalizeEndpointId(rec.endpointId);
        if (!norm || revokedSet.has(norm)) continue;
        if (rec.tenantId) {
          if (rec.tunnelTargetPort !== void 0) {
            validateTunnelTargetPort(rec.tunnelTargetPort);
          }
          const binding = {
            tenantId: rec.tenantId,
            allowedNodeIds: rec.allowedNodeIds ? [...rec.allowedNodeIds] : void 0,
            tunnelTargetPort: rec.tunnelTargetPort
          };
          this.assertNoCrossTenantPortCollisions(norm, binding);
          this.peerTenantsMap.set(norm, binding);
        }
        if (!this.multiTenantEnabled || this.peerTenantsMap.has(norm)) {
          persistedPeerIds.push(norm);
        }
      }
    }
    const staticAllowed = this.config.allowedPeerIds?.map(normalizeEndpointId).filter((id) => id.length > 0 && !revokedSet.has(id));
    let effectiveAllowedPeers;
    if (this.multiTenantEnabled) {
      const staticTenantIds = Object.keys(this.config.peerTenants ?? {}).map(normalizeEndpointId).filter((id) => id.length > 0 && !revokedSet.has(id));
      const baseStatic = staticAllowed !== void 0 ? staticTenantIds.filter((id) => new Set(staticAllowed).has(id)) : staticTenantIds;
      effectiveAllowedPeers = Array.from(/* @__PURE__ */ new Set([...baseStatic, ...persistedPeerIds]));
    } else if (staticAllowed !== void 0 || persistedPeerIds.length > 0 || revokedSet.size > 0) {
      effectiveAllowedPeers = Array.from(/* @__PURE__ */ new Set([...staticAllowed ?? [], ...persistedPeerIds]));
    }
    return {
      effectiveAllowedPeers,
      revokedPeerIds: Array.from(revokedSet)
    };
  }
  async start() {
    if (this.endpoint) return this.getStatus();
    if (this.startPromise) return this.startPromise;
    const myEpoch = ++this.lifecycleEpoch;
    this.lastError = void 0;
    const run = (async () => {
      let unsub;
      try {
        const { effectiveAllowedPeers, revokedPeerIds } = this.hydrateFromPairingStore();
        await this.ensureTenantWebInstances();
        if (this.lifecycleEpoch !== myEpoch) {
          await this.tenantWebManager?.stopAll().catch(() => {
          });
          this.tenantWebManager = void 0;
          return this.getStatus();
        }
        let endpoint = this.injectedEndpoint;
        const tunnelEnabled = Boolean(this.config.tunnel?.enabled);
        const peerTargets = this.collectPeerTunnelTargets();
        if (!endpoint) {
          const mod = await loadIrohTransportModule();
          if (this.lifecycleEpoch !== myEpoch) {
            await this.tenantWebManager?.stopAll().catch(() => {
            });
            this.tenantWebManager = void 0;
            return this.getStatus();
          }
          endpoint = new mod.IrohServerEndpoint({
            secretKeyPath: this.config.secretKeyPath,
            secretKeyHex: this.config.secretKeyHex,
            relayMode: this.config.relayMode,
            relayUrls: this.config.relayUrls,
            allowedPeerIds: effectiveAllowedPeers,
            alpn: this.config.alpn,
            maxFrameBytes: this.config.maxFrameBytes,
            tunnel: tunnelEnabled ? {
              enabled: true,
              alpn: this.config.tunnel?.alpn,
              maxStreamsPerPeer: this.config.tunnel?.maxStreamsPerPeer,
              idleTimeoutMs: this.config.tunnel?.idleTimeoutMs,
              peerTargets
            } : void 0
          });
        }
        unsub = endpoint.onChannel((channel) => {
          const rawPeerId = channel.remoteEndpointId;
          const remoteEndpointId = typeof rawPeerId === "string" && rawPeerId.trim().length > 0 ? normalizeEndpointId(rawPeerId) : void 0;
          const binding = remoteEndpointId ? this.peerTenantsMap.get(remoteEndpointId) : void 0;
          if (this.multiTenantEnabled && !binding) {
            void channel.close().catch(() => {
            });
            return;
          }
          void this.bus.attachTransport(channel, {
            expectedTrustTier: "remote-node",
            handshakeTimeoutMs: this.config.handshakeTimeoutMs ?? 1e4,
            tenantId: binding?.tenantId,
            peerEndpointId: remoteEndpointId,
            allowedNodeIds: binding?.allowedNodeIds
          }).catch(() => {
          });
        });
        await endpoint.start();
        if (this.lifecycleEpoch !== myEpoch) {
          unsub();
          if (this.endpoint !== endpoint) {
            await endpoint.stop().catch(() => {
            });
          }
          return this.getStatus();
        }
        if (this.injectedEndpoint) {
          if (this.pairingStore) {
            for (const revokedId of revokedPeerIds) {
              await endpoint.revokePeer(revokedId).catch(() => {
              });
            }
            for (const peerId of effectiveAllowedPeers ?? []) {
              await endpoint.allowPeer(peerId);
            }
          }
          if (tunnelEnabled && peerTargets && endpoint.setPeerTunnelTarget) {
            for (const [peerId, port] of Object.entries(peerTargets)) {
              await endpoint.setPeerTunnelTarget(peerId, port);
            }
          }
          if (this.lifecycleEpoch !== myEpoch) {
            unsub();
            if (this.endpoint !== endpoint) {
              await endpoint.stop().catch(() => {
              });
            }
            return this.getStatus();
          }
        }
        this.unsubChannel = unsub;
        this.endpoint = endpoint;
        return this.getStatus();
      } catch (err) {
        unsub?.();
        if (this.lifecycleEpoch === myEpoch) {
          this.lastError = err instanceof Error ? err.message : String(err);
          await this.tenantWebManager?.stopAll().catch(() => {
          });
          this.tenantWebManager = void 0;
        }
        throw err;
      }
    })();
    this.startPromise = run;
    try {
      return await run;
    } finally {
      if (this.startPromise === run) {
        this.startPromise = void 0;
      }
    }
  }
  async allowPeer(endpointId, binding) {
    if (!this.endpoint) throw new Error("IrohGatewayBridge is not started");
    if (this.multiTenantEnabled && !binding) {
      throw new Error(
        "PEER_TENANT_REQUIRED: binding with tenantId is required when peerTenants is enabled"
      );
    }
    const norm = normalizeEndpointId(endpointId);
    let normalizedBinding;
    if (binding) {
      normalizedBinding = { ...binding };
      if (normalizedBinding.tunnelTargetPort !== void 0) {
        validateTunnelTargetPort(normalizedBinding.tunnelTargetPort);
      } else if (this.tenantWebManager) {
        const managedPort = this.tenantWebManager.getTenantPort(normalizedBinding.tenantId);
        if (managedPort !== void 0) {
          normalizedBinding.tunnelTargetPort = managedPort;
        }
      }
      this.assertNoCrossTenantPortCollisions(norm, normalizedBinding);
    }
    await this.endpoint.allowPeer(norm);
    if (normalizedBinding) {
      if (normalizedBinding.tunnelTargetPort !== void 0 && this.endpoint.setPeerTunnelTarget) {
        try {
          await this.endpoint.setPeerTunnelTarget(norm, normalizedBinding.tunnelTargetPort);
        } catch (err) {
          await this.endpoint.revokePeer(norm).catch(() => {
          });
          throw err;
        }
      }
      this.peerTenantsMap.set(norm, normalizedBinding);
    }
  }
  async revokePeer(endpointId) {
    if (!this.endpoint) throw new Error("IrohGatewayBridge is not started");
    const norm = normalizeEndpointId(endpointId);
    this.peerTenantsMap.delete(norm);
    try {
      await this.endpoint.revokePeer(norm);
    } finally {
      await this.bus.disconnectNodesByPeer(norm);
    }
  }
  async listAllowedPeers() {
    if (!this.endpoint) throw new Error("IrohGatewayBridge is not started");
    return this.endpoint.listAllowedPeers();
  }
  async openPairingWindow(token, ttlMs = 6e4) {
    if (!this.endpoint) throw new Error("IrohGatewayBridge is not started");
    if (typeof this.endpoint.openPairingWindow !== "function") {
      throw new Error("Iroh endpoint does not support openPairingWindow");
    }
    return this.endpoint.openPairingWindow(token, ttlMs);
  }
  async closePairingWindow() {
    if (!this.endpoint?.closePairingWindow) return;
    await this.endpoint.closePairingWindow();
  }
  async listPendingPairings() {
    if (!this.endpoint?.listPendingPairings) return [];
    return await this.endpoint.listPendingPairings();
  }
  async stop() {
    this.lifecycleEpoch += 1;
    this.startPromise = void 0;
    this.unsubChannel?.();
    this.unsubChannel = void 0;
    const ep = this.endpoint;
    this.endpoint = void 0;
    const mgr = this.tenantWebManager;
    this.tenantWebManager = void 0;
    if (ep) {
      await ep.stop().catch(() => {
      });
    }
    if (mgr) {
      await mgr.stopAll().catch(() => {
      });
    }
  }
};

// src/stdio-host.ts
import { execFile as execFile2, spawn as spawn2 } from "node:child_process";

// ../node-sdk/dist/node-client.js
import { randomUUID as randomUUID3 } from "node:crypto";

// ../node-sdk/dist/transport-stdio.js
var DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;
var StdioTransport = class {
  kind = "stdio";
  input;
  output;
  errorOutput;
  maxLineBytes;
  frameHandlers = /* @__PURE__ */ new Set();
  closeHandlers = /* @__PURE__ */ new Set();
  chunks = [];
  bufferedBytes = 0;
  discardingOversizedLine = false;
  closed = false;
  constructor(options = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.errorOutput = options.errorOutput ?? process.stderr;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.input.on("data", this.onData);
    this.input.on("end", this.onEnd);
    this.input.on("close", this.onEnd);
    this.input.on("error", this.onError);
  }
  logError(msg) {
    try {
      this.errorOutput.write(`[StdioTransport] ${msg}
`);
    } catch {
    }
  }
  resetPendingLine() {
    this.chunks = [];
    this.bufferedBytes = 0;
  }
  onData = (chunk) => {
    if (this.closed)
      return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (incoming.length === 0)
      return;
    let offset = 0;
    while (offset < incoming.length && !this.closed) {
      const nlIdx = incoming.indexOf(10, offset);
      if (this.discardingOversizedLine) {
        if (nlIdx === -1)
          return;
        this.discardingOversizedLine = false;
        offset = nlIdx + 1;
        continue;
      }
      if (nlIdx === -1) {
        const tail = offset === 0 ? incoming : incoming.subarray(offset);
        if (this.bufferedBytes + tail.length > this.maxLineBytes) {
          this.logError(`frame exceeds maxLineBytes (${this.maxLineBytes}); dropping line`);
          this.resetPendingLine();
          this.discardingOversizedLine = true;
          return;
        }
        this.chunks.push(tail);
        this.bufferedBytes += tail.length;
        return;
      }
      const segment = incoming.subarray(offset, nlIdx);
      const totalLen = this.bufferedBytes + segment.length;
      if (totalLen > this.maxLineBytes) {
        this.logError(`line exceeds maxLineBytes (${this.maxLineBytes}); skipped`);
        this.resetPendingLine();
      } else {
        let lineBuf;
        if (this.chunks.length === 0) {
          lineBuf = segment;
        } else {
          if (segment.length > 0) {
            this.chunks.push(segment);
          }
          lineBuf = Buffer.concat(this.chunks, totalLen);
          this.resetPendingLine();
        }
        const line = lineBuf.toString("utf8").trim();
        if (line.length > 0) {
          this.handleLine(line);
        }
      }
      offset = nlIdx + 1;
    }
  };
  handleLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.logError(`invalid JSON frame: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const res = validateWireFrame(parsed);
    if (!res.ok || !res.value) {
      this.logError(`invalid wire frame: ${res.error ?? "unknown"}`);
      return;
    }
    for (const handler of this.frameHandlers) {
      try {
        handler(res.value);
      } catch (err) {
        this.logError(`frame handler error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  onEnd = () => {
    this.emitClose("eof");
  };
  onError = (err) => {
    this.logError(`input error: ${err instanceof Error ? err.message : String(err)}`);
    this.emitClose("input-error");
  };
  emitClose(reason) {
    if (this.closed)
      return;
    this.closed = true;
    this.resetPendingLine();
    this.discardingOversizedLine = false;
    this.input.off("data", this.onData);
    this.input.off("end", this.onEnd);
    this.input.off("close", this.onEnd);
    this.input.off("error", this.onError);
    for (const handler of this.closeHandlers) {
      try {
        handler(reason);
      } catch {
      }
    }
  }
  async send(frame, _opts) {
    if (this.closed) {
      throw new Error("StdioTransport is closed");
    }
    const line = `${JSON.stringify(frame)}
`;
    if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
      throw new Error(`Outgoing frame exceeds maxLineBytes (${this.maxLineBytes})`);
    }
    await new Promise((resolve4, reject) => {
      this.output.write(line, "utf8", (err) => {
        if (err)
          reject(err);
        else
          resolve4();
      });
    });
  }
  onFrame(handler) {
    this.frameHandlers.add(handler);
    return () => {
      this.frameHandlers.delete(handler);
    };
  }
  onClose(handler) {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }
  async close() {
    this.emitClose("closed");
  }
};

// ../../node_modules/.pnpm/ws@8.23.1/node_modules/ws/wrapper.mjs
var import_stream = __toESM(require_stream(), 1);
var import_extension = __toESM(require_extension(), 1);
var import_permessage_deflate = __toESM(require_permessage_deflate(), 1);
var import_receiver = __toESM(require_receiver(), 1);
var import_sender = __toESM(require_sender(), 1);
var import_subprotocol = __toESM(require_subprotocol(), 1);
var import_websocket = __toESM(require_websocket(), 1);
var import_websocket_server = __toESM(require_websocket_server(), 1);

// ../node-sdk/dist/transport-ws.js
var DEFAULT_MAX_PAYLOAD = 4 * 1024 * 1024;

// src/stdio-host.ts
var MAX_STDERR_TAIL_CHARS = 8 * 1024;
var STRIPPED_EXACT_ENV_KEYS = /* @__PURE__ */ new Set([
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "ELECTRON_RUN_AS_NODE",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
  "BASH_ENV"
]);
var SENSITIVE_ENV_KEY_RE = /^(?:DSH_.*|(?:OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE_API|AZURE_OPENAI|COHERE|MISTRAL|HF_TOKEN|HUGGING_FACE|AWS_SECRET|AWS_ACCESS|AWS_SESSION|GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|NPM_TOKEN)_?.*|.*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY).*)$/i;
function buildSanitizedChildEnv(baseEnv = process.env, extraEnv) {
  const clean = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === void 0) continue;
    if (STRIPPED_EXACT_ENV_KEYS.has(key.toUpperCase())) continue;
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
    clean[key] = value;
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      clean[key] = value;
    }
  }
  return clean;
}
async function killProcessTreeAsync(child) {
  const pid = child.pid;
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    const failed = await new Promise((resolve4) => {
      execFile2(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 5e3 },
        (err) => resolve4(Boolean(err))
      );
    });
    if (failed && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
    }
  }
}
var StdioNodeHost = class {
  bus;
  children = /* @__PURE__ */ new Map();
  constructor(bus) {
    this.bus = bus;
  }
  async startNode(spec) {
    if (this.children.has(spec.id)) {
      throw new Error(`Stdio node "${spec.id}" is already running`);
    }
    const child = spawn2(spec.command, spec.args ?? [], {
      cwd: spec.cwd,
      env: buildSanitizedChildEnv(process.env, spec.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32"
    });
    if (!child.stdin || !child.stdout) {
      await killProcessTreeAsync(child);
      throw new Error(`Failed to open stdio pipes for node "${spec.id}"`);
    }
    const transport = new StdioTransport({
      input: child.stdout,
      output: child.stdin
    });
    const record = { spec, child, transport, stderrTail: "" };
    this.children.set(spec.id, record);
    child.stderr?.on("data", (chunk) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const combined = record.stderrTail + text;
      record.stderrTail = combined.length > MAX_STDERR_TAIL_CHARS ? combined.slice(-MAX_STDERR_TAIL_CHARS) : combined;
      if (spec.onStderr) {
        try {
          spec.onStderr(text);
        } catch {
        }
      }
    });
    let spawnError;
    child.once("error", (err) => {
      spawnError = err instanceof Error ? err : new Error(String(err));
      if (this.children.get(spec.id) === record) {
        this.children.delete(spec.id);
      }
      void transport.close();
    });
    child.once("exit", () => {
      if (this.children.get(spec.id) === record) {
        this.children.delete(spec.id);
      }
      void transport.close();
    });
    try {
      const manifest = await this.bus.attachTransport(transport, {
        expectedTrustTier: "isolated-proc",
        handshakeTimeoutMs: spec.handshakeTimeoutMs ?? 1e4
      });
      return manifest;
    } catch (err) {
      await this.stopNode(spec.id);
      throw spawnError ?? err;
    }
  }
  async stopNode(id) {
    const record = this.children.get(id);
    if (!record) return;
    this.children.delete(id);
    await record.transport.close().catch(() => {
    });
    try {
      record.child.stdin?.end();
    } catch {
    }
    if (record.child.exitCode !== null || record.child.killed) {
      return;
    }
    const exited = await new Promise((resolve4) => {
      const timer = setTimeout(() => resolve4(false), 600);
      timer.unref?.();
      record.child.once("exit", () => {
        clearTimeout(timer);
        resolve4(true);
      });
    });
    if (!exited) {
      await killProcessTreeAsync(record.child);
    }
  }
  async stopAll() {
    const ids = Array.from(this.children.keys());
    await Promise.all(ids.map((id) => this.stopNode(id)));
  }
};

// src/ws-gateway.ts
import { randomBytes as randomBytes2, timingSafeEqual as timingSafeEqual2 } from "node:crypto";
import { createServer } from "node:http";
var WORKBENCH_WS_SUBPROTOCOL = "workbench.v2";
var DEFAULT_MAX_PAYLOAD2 = 4 * 1024 * 1024;
var MAX_CLOSE_REASON_BYTES = 120;
var LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "::1"]);
function formatUrlHost(host) {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}
function stripIpv6Brackets(host) {
  const lower = host.trim().toLowerCase();
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}
function parseHostHeader(rawHost) {
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    const hostname = trimmed.slice(1, closeIdx).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) return { hostname };
    if (!rest.startsWith(":")) return null;
    const portStr = rest.slice(1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const port = Number.parseInt(portStr, 10);
    if (port < 1 || port > 65535) return null;
    return { hostname, port };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx !== -1 && trimmed.indexOf(":") === colonIdx) {
    const hostname = trimmed.slice(0, colonIdx).toLowerCase();
    const portStr = trimmed.slice(colonIdx + 1);
    if (!hostname || !/^\d{1,5}$/.test(portStr)) return null;
    const port = Number.parseInt(portStr, 10);
    if (port < 1 || port > 65535) return null;
    return { hostname, port };
  }
  if (trimmed.includes(":")) return null;
  return { hostname: trimmed.toLowerCase() };
}
function isAllowedHostHeader(rawHost, boundHost, actualPort, extraAllowedHosts) {
  if (typeof rawHost !== "string" || rawHost.trim().length === 0) {
    return { ok: false, missing: true };
  }
  const parsed = parseHostHeader(rawHost);
  if (!parsed) {
    return { ok: false, missing: false };
  }
  if (parsed.port !== void 0 && actualPort > 0 && parsed.port !== actualPort) {
    return { ok: false, missing: false };
  }
  const normBound = stripIpv6Brackets(boundHost);
  if (parsed.hostname === normBound) return { ok: true };
  if (LOOPBACK_HOSTS.has(normBound) && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return { ok: true };
  }
  for (const allowed of extraAllowedHosts) {
    if (parsed.hostname === stripIpv6Brackets(allowed)) {
      return { ok: true };
    }
  }
  return { ok: false, missing: false };
}
function parseRequestUrl(rawUrl, host, port) {
  const pathPart = rawUrl && rawUrl.length > 0 ? rawUrl : "/";
  if (!pathPart.startsWith("/") || pathPart.startsWith("//")) {
    return null;
  }
  const baseOrigin = `http://${formatUrlHost(host)}:${port || 80}`;
  try {
    const parsed = new URL(pathPart, baseOrigin);
    if (parsed.origin !== baseOrigin) return null;
    return parsed;
  } catch {
    return null;
  }
}
function truncateCloseReason(reason) {
  const buf = Buffer.from(reason, "utf8");
  if (buf.length <= MAX_CLOSE_REASON_BYTES) return reason;
  let end = MAX_CLOSE_REASON_BYTES;
  while (end > 0 && (buf[end] & 192) === 128) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}
function safeTokenEquals(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual2(bufA, bufB);
}
function isAllowedOrigin(origin, extraAllowed) {
  if (extraAllowed.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}
function extractRequestToken(req) {
  const rawProto = req.headers["sec-websocket-protocol"];
  const offered = typeof rawProto === "string" ? rawProto.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const hasWorkbenchSubprotocol = offered.includes(WORKBENCH_WS_SUBPROTOCOL);
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return {
      token: auth.slice("Bearer ".length).trim(),
      viaSubprotocol: false,
      hasWorkbenchSubprotocol
    };
  }
  for (const part of offered) {
    if (part.startsWith("wb-token.")) {
      return {
        token: part.slice("wb-token.".length),
        viaSubprotocol: true,
        hasWorkbenchSubprotocol
      };
    }
  }
  return { viaSubprotocol: false, hasWorkbenchSubprotocol };
}
function normalizeNodeTokens(raw) {
  if (raw === void 0) return void 0;
  if (Array.isArray(raw)) {
    return raw.map((entry) => ({
      token: entry.token,
      tenantId: normalizeTenantId(entry.tenantId),
      allowedNodeIds: entry.allowedNodeIds
    }));
  }
  const out = [];
  for (const [tenantId, token] of Object.entries(raw)) {
    out.push({
      token,
      tenantId: normalizeTenantId(tenantId)
    });
  }
  return out;
}
function hasTokenQueryParam(url) {
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === "token") return true;
  }
  return false;
}
var WsServerTransport = class {
  kind = "websocket";
  ws;
  frameHandlers = /* @__PURE__ */ new Set();
  closeHandlers = /* @__PURE__ */ new Set();
  closed = false;
  closing = false;
  handshakeCompleted = false;
  constructor(ws) {
    this.ws = ws;
    ws.on("message", (data, isBinary) => {
      if (this.closed || this.closing) return;
      if (isBinary) {
        this.failProtocol(1007, "INVALID_JSON", "Binary WebSocket frames are not allowed");
        return;
      }
      const text = typeof data === "string" ? data : data.toString("utf8");
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.failProtocol(1007, "INVALID_JSON", "Malformed JSON frame");
        return;
      }
      const res = validateWireFrame(parsed);
      if (!res.ok || !res.value) {
        this.failProtocol(1008, "INVALID_FRAME", res.error ?? "Invalid wire frame");
        return;
      }
      for (const handler of this.frameHandlers) {
        handler(res.value);
      }
    });
    ws.on("close", (_code, reasonBuf) => {
      this.emitClose(reasonBuf ? reasonBuf.toString("utf8") : "ws-closed");
    });
    ws.on("error", () => {
    });
  }
  failProtocol(wsCode, code, message) {
    if (this.closed || this.closing) return;
    this.closing = true;
    const reason = truncateCloseReason(`${code}: ${message}`);
    const closeWs = () => {
      try {
        if (this.ws.readyState === 1 || this.ws.readyState === 0) {
          this.ws.close(wsCode, reason);
        }
      } catch {
      }
    };
    if (!this.handshakeCompleted && this.ws.readyState === 1) {
      const ackPayload = JSON.stringify({
        type: "hello:ack",
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        error: { code, message }
      });
      try {
        this.ws.send(ackPayload, () => {
          closeWs();
        });
      } catch {
        closeWs();
      }
      this.emitClose(reason);
      return;
    }
    this.emitClose(reason);
    closeWs();
  }
  emitClose(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.closeHandlers) {
      try {
        handler(reason);
      } catch {
      }
    }
  }
  get bufferedAmount() {
    return this.ws.bufferedAmount;
  }
  getBufferedBytes() {
    return this.ws.bufferedAmount;
  }
  async send(frame, _opts) {
    if (this.closed || this.ws.readyState !== 1) {
      throw new Error("WsServerTransport is closed");
    }
    const payload = JSON.stringify(frame);
    await new Promise((resolve4, reject) => {
      this.ws.send(payload, (err) => {
        if (err) reject(err);
        else {
          if (frame.type === "hello:ack" && frame.ok === true) {
            this.handshakeCompleted = true;
          }
          resolve4();
        }
      });
    });
  }
  onFrame(handler) {
    this.frameHandlers.add(handler);
    return () => this.frameHandlers.delete(handler);
  }
  onClose(handler) {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }
  async close() {
    if (this.closed) return;
    this.emitClose("closed");
    try {
      this.ws.close(1e3, "normal closure");
    } catch {
    }
  }
};
function rejectUpgrade(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r
Connection: close\r
Content-Length: 0\r
\r
`);
  } catch {
  } finally {
    socket.destroy();
  }
}
function writeJson2(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(body));
}
var WsGatewayServer = class {
  adminToken;
  authToken;
  nodeTokens;
  bus;
  host;
  requestedPort;
  allowedOrigins;
  allowedHosts;
  maxPayloadBytes;
  handshakeTimeoutMs;
  httpServer;
  wss;
  actualPort = 0;
  constructor(bus, options = {}) {
    this.bus = bus;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.adminToken = options.adminToken ?? options.authToken ?? randomBytes2(32).toString("hex");
    this.authToken = this.adminToken;
    this.nodeTokens = normalizeNodeTokens(options.nodeTokens);
    this.allowedOrigins = options.allowedOrigins ?? [];
    this.allowedHosts = options.allowedHosts ?? [];
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD2;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 1e4;
  }
  get port() {
    return this.actualPort;
  }
  get wsUrl() {
    return `ws://${formatUrlHost(this.host)}:${this.actualPort}/ws`;
  }
  authenticateWsToken(token) {
    if (!token) return { ok: false };
    if (this.nodeTokens !== void 0) {
      let matched;
      for (const entry of this.nodeTokens) {
        if (entry.token && safeTokenEquals(token, entry.token)) {
          matched = entry;
        }
      }
      if (!matched) return { ok: false };
      return {
        ok: true,
        tenantId: matched.tenantId,
        allowedNodeIds: matched.allowedNodeIds
      };
    }
    if (safeTokenEquals(token, this.authToken)) {
      return { ok: true, tenantId: DEFAULT_TENANT_ID };
    }
    return { ok: false };
  }
  async start() {
    if (this.httpServer) return;
    const wss = new import_websocket_server.default({
      noServer: true,
      maxPayload: this.maxPayloadBytes,
      handleProtocols: (protocols) => {
        return protocols.has(WORKBENCH_WS_SUBPROTOCOL) ? WORKBENCH_WS_SUBPROTOCOL : false;
      }
    });
    this.wss = wss;
    const server = createServer((req, res) => {
      this.handleHttp(req, res);
    });
    this.httpServer = server;
    server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head, wss);
    });
    await new Promise((resolve4, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        const addr = server.address();
        this.actualPort = typeof addr === "object" && addr ? addr.port : this.requestedPort;
        resolve4();
      });
    });
  }
  handleHttp(req, res) {
    const hostCheck = isAllowedHostHeader(
      req.headers.host,
      this.host,
      this.actualPort,
      this.allowedHosts
    );
    if (!hostCheck.ok) {
      writeJson2(res, hostCheck.missing ? 400 : 403, {
        ok: false,
        code: hostCheck.missing ? "INVALID_HOST" : "FORBIDDEN_HOST"
      });
      return;
    }
    const url = parseRequestUrl(req.url, this.host, this.actualPort);
    if (!url) {
      writeJson2(res, 400, { ok: false, code: "INVALID_URL" });
      return;
    }
    if (hasTokenQueryParam(url)) {
      writeJson2(res, 400, { ok: false, code: "TOKEN_IN_QUERY_FORBIDDEN" });
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && !isAllowedOrigin(origin, this.allowedOrigins)) {
      writeJson2(res, 403, { ok: false, code: "FORBIDDEN_ORIGIN" });
      return;
    }
    if (url.pathname === "/health" && req.method === "GET") {
      writeJson2(res, 200, { ok: true });
      return;
    }
    const { token } = extractRequestToken(req);
    if (!token || !safeTokenEquals(token, this.adminToken)) {
      writeJson2(res, 401, { ok: false, code: "UNAUTHORIZED" });
      return;
    }
    if (url.pathname === "/nodes" && req.method === "GET") {
      writeJson2(res, 200, { ok: true, nodes: this.bus.listNodes() });
      return;
    }
    writeJson2(res, 404, { ok: false, code: "NOT_FOUND" });
  }
  handleUpgrade(req, socket, head, wss) {
    const hostCheck = isAllowedHostHeader(
      req.headers.host,
      this.host,
      this.actualPort,
      this.allowedHosts
    );
    if (!hostCheck.ok) {
      rejectUpgrade(socket, hostCheck.missing ? 400 : 403, hostCheck.missing ? "Bad Request" : "Forbidden Host");
      return;
    }
    const url = parseRequestUrl(req.url, this.host, this.actualPort);
    if (!url) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (hasTokenQueryParam(url)) {
      rejectUpgrade(socket, 400, "TOKEN_IN_QUERY_FORBIDDEN");
      return;
    }
    if (url.pathname !== "/ws") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && !isAllowedOrigin(origin, this.allowedOrigins)) {
      rejectUpgrade(socket, 403, "Forbidden Origin");
      return;
    }
    const auth = extractRequestToken(req);
    if (auth.viaSubprotocol && !auth.hasWorkbenchSubprotocol) {
      rejectUpgrade(socket, 400, "MISSING_WORKBENCH_SUBPROTOCOL");
      return;
    }
    const verified = this.authenticateWsToken(auth.token);
    if (!verified.ok) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const transport = new WsServerTransport(ws);
      void this.bus.attachTransport(transport, {
        expectedTrustTier: "remote-node",
        handshakeTimeoutMs: this.handshakeTimeoutMs,
        tenantId: verified.tenantId,
        allowedNodeIds: verified.allowedNodeIds
      }).catch(() => {
      });
    });
  }
  async stop() {
    if (this.wss) {
      for (const client of this.wss.clients) {
        try {
          client.close(1001, "gateway shutdown");
        } catch {
        }
      }
      await new Promise((resolve4) => this.wss?.close(() => resolve4()));
      this.wss = void 0;
    }
    if (this.httpServer) {
      this.httpServer.closeAllConnections?.();
      await new Promise((resolve4) => this.httpServer?.close(() => resolve4()));
      this.httpServer = void 0;
    }
  }
};

// src/index.ts
var name = "workbench-device-gateway";
var VALID_QUERY_TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function writeJson3(res, status, body, extraHeaders) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders });
  res.end(JSON.stringify(body));
}
function reportGatewayError(ctx, scope, err) {
  const msg = `[${name}] ${scope} failed:`;
  try {
    if (typeof ctx.logger === "function") {
      const scoped = ctx.logger(name);
      if (typeof scoped?.error === "function") return void scoped.error(msg, err);
      const direct = ctx.logger.error;
      if (typeof direct === "function") return void direct.call(ctx.logger, msg, err);
    } else if (typeof ctx.logger?.error === "function") {
      return void ctx.logger.error(msg, err);
    }
  } catch {
  }
  console.error(msg, err);
}
function hasTokenInQuery(rawUrl) {
  if (!rawUrl) return false;
  try {
    for (const key of new URL(rawUrl, "http://dsh.invalid").searchParams.keys()) {
      if (key.toLowerCase() === "token") return true;
    }
    return false;
  } catch {
    return /[?&]token(?:=|&|$)/i.test(rawUrl);
  }
}
function isAllowedOwnerPeer(peer) {
  if (typeof peer !== "object" || peer === null || Array.isArray(peer)) return false;
  if ("principal" in peer) {
    const principal = peer.principal;
    return typeof principal === "object" && principal !== null && principal.kind === "owner";
  }
  const id = peer.id;
  return typeof id === "string" && id.trim().length > 0;
}
async function admitOwnerRequest(connection, req, res, preVerifiedPeer) {
  if (hasTokenInQuery(req.url)) {
    writeJson3(res, 400, { ok: false, code: "TOKEN_IN_QUERY_FORBIDDEN", error: "Token in URL query string is forbidden" });
    return false;
  }
  if (preVerifiedPeer !== void 0) {
    if (!isAllowedOwnerPeer(preVerifiedPeer)) {
      writeJson3(res, 403, { ok: false, code: "FORBIDDEN_NON_OWNER", error: "Forbidden" });
      return false;
    }
    return true;
  }
  if (typeof connection?.admit !== "function") {
    writeJson3(res, 503, { ok: false, code: "ADMIT_UNAVAILABLE", error: "admit unavailable (fail-closed)" });
    return false;
  }
  let normalizedUrl;
  try {
    normalizedUrl = new URL(req.url ?? "/", "http://dsh.invalid").href;
  } catch {
    writeJson3(res, 400, { ok: false, code: "INVALID_URL", error: "Invalid request URL" });
    return false;
  }
  const admission = await connection.admit({
    headers: req.headers,
    method: req.method,
    url: normalizedUrl,
    transport: "http",
    socket: req.socket
  });
  if (admission === false || admission == null || typeof admission !== "object" || "rejection" in admission && Boolean(admission.rejection)) {
    const rej = typeof admission === "object" && admission !== null ? admission.rejection : void 0;
    const status = typeof rej === "number" ? rej : 403;
    writeJson3(res, status, {
      ok: false,
      code: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN_NON_OWNER",
      error: status === 401 ? "Unauthorized" : "Forbidden"
    });
    return false;
  }
  if (!("peer" in admission) || !isAllowedOwnerPeer(admission.peer)) {
    writeJson3(res, 403, { ok: false, code: "FORBIDDEN_NON_OWNER", error: "Forbidden" });
    return false;
  }
  return true;
}
async function admitDshRequest(connection, req, res, preVerifiedPeer) {
  return admitOwnerRequest(connection, req, res, preVerifiedPeer);
}
function resolveService(subCtx, key) {
  try {
    return subCtx.get?.(key) ?? subCtx[key];
  } catch {
    return void 0;
  }
}
function parseOptionalTenantQuery(rawUrl) {
  let reqUrl;
  try {
    reqUrl = new URL(rawUrl ?? "/", "http://127.0.0.1");
  } catch {
    return { ok: false };
  }
  if (!reqUrl.searchParams.has("tenantId")) return { ok: true, tenantId: void 0 };
  const rawTenant = reqUrl.searchParams.get("tenantId") ?? "";
  return !rawTenant || rawTenant.includes("..") || !VALID_QUERY_TENANT_RE.test(rawTenant) ? { ok: false } : { ok: true, tenantId: rawTenant };
}
function isSafetyController(v) {
  return "guard" in v && typeof v.guard === "function";
}
function apply(ctx, config = {}) {
  const startedAt = Date.now();
  const policy = { rules: config.accessRules ?? [], allowWildcardAll: false };
  let injectedLedger;
  let injectedEstopStore;
  const pendingMemoryLatches = /* @__PURE__ */ new Map();
  const delegatedEstopStore = {
    latch: (input) => {
      if (injectedEstopStore) return injectedEstopStore.latch(input);
      const scopeKey = formatEstopScopeKey(input.scope);
      const nowMs = input.nowMs ?? Date.now();
      pendingMemoryLatches.set(scopeKey, {
        scope: input.scope,
        reason: input.reason,
        latchedBy: input.latchedBy,
        nowMs
      });
      return {
        scopeKey,
        tenantId: input.scope?.tenantId ?? "default",
        nodeId: input.scope?.nodeId ?? null,
        latched: true,
        reason: input.reason,
        latchedBy: input.latchedBy,
        latchedAtMs: nowMs
      };
    },
    reset: (input) => {
      if (injectedEstopStore) return injectedEstopStore.reset(input);
      const scopeKey = formatEstopScopeKey(input.scope);
      const existing = pendingMemoryLatches.get(scopeKey);
      if (!existing) return null;
      pendingMemoryLatches.delete(scopeKey);
      return {
        scopeKey,
        tenantId: existing.scope?.tenantId ?? "default",
        nodeId: existing.scope?.nodeId ?? null,
        latched: false,
        reason: existing.reason,
        latchedBy: existing.latchedBy,
        latchedAtMs: existing.nowMs,
        resetBy: input.resetBy,
        resetAtMs: input.nowMs ?? Date.now()
      };
    },
    isLatched: (scope) => {
      if (injectedEstopStore) return injectedEstopStore.isLatched(scope);
      if (pendingMemoryLatches.has("global")) return true;
      if (scope?.tenantId !== void 0 && pendingMemoryLatches.has(formatEstopScopeKey({ tenantId: scope.tenantId }))) {
        return true;
      }
      return pendingMemoryLatches.has(formatEstopScopeKey(scope));
    },
    listActiveLatches: (tenantId) => {
      if (injectedEstopStore) return injectedEstopStore.listActiveLatches(tenantId);
      const out = [];
      for (const [scopeKey, entry] of pendingMemoryLatches.entries()) {
        const recTenant = entry.scope?.tenantId ?? "default";
        if (tenantId !== void 0 && scopeKey !== "global" && recTenant !== tenantId) continue;
        out.push({
          scopeKey,
          tenantId: recTenant,
          nodeId: entry.scope?.nodeId ?? null,
          latched: true,
          reason: entry.reason,
          latchedBy: entry.latchedBy,
          latchedAtMs: entry.nowMs
        });
      }
      return out;
    }
  };
  const physicalSafety = config.physicalSafety ? isSafetyController(config.physicalSafety) ? config.physicalSafety : createPhysicalSafetyGuard({
    ...config.physicalSafety,
    estopStore: config.physicalSafety.estopStore ?? delegatedEstopStore
  }) : void 0;
  const bus = new DeviceCapabilityBus({
    policy,
    physicalSafety,
    streamBackpressure: config.streamBackpressure,
    liveness: config.liveness
  });
  if (typeof ctx.provide === "function") ctx.provide("deviceBus", bus);
  else ctx.deviceBus = bus;
  const transportErrors = { stdio: {} };
  const stdioHost = new StdioNodeHost(bus);
  const wsServer = config.wsEnabled ? new WsGatewayServer(bus, {
    host: config.host,
    port: config.port,
    authToken: config.authToken,
    adminToken: config.adminToken,
    nodeTokens: config.nodeTokens,
    allowedOrigins: config.allowedOrigins,
    allowedHosts: config.allowedHosts
  }) : void 0;
  const irohPairingStore = config.iroh?.enabled ? config.iroh.pairingStore ?? new IrohPairingStore({ dshHome: config.irohPairingDshHome }) : void 0;
  const irohBridge = config.iroh?.enabled && irohPairingStore ? new IrohGatewayBridge(bus, config.iroh, void 0, irohPairingStore) : void 0;
  for (const spec of config.stdioNodes ?? []) {
    void stdioHost.startNode(spec).catch((err) => {
      transportErrors.stdio[spec.id] = err instanceof Error ? err.message : String(err);
      reportGatewayError(ctx, `stdioHost.startNode(${spec.id})`, err);
    });
  }
  if (wsServer) {
    void wsServer.start().catch((err) => {
      transportErrors.ws = err instanceof Error ? err.message : String(err);
      reportGatewayError(ctx, "wsServer.start", err);
    });
  }
  if (irohBridge) {
    void irohBridge.start().catch((err) => {
      transportErrors.iroh = err instanceof Error ? err.message : String(err);
      reportGatewayError(ctx, "irohBridge.start", err);
    });
  }
  ctx.effect?.(() => () => {
    void stdioHost.stopAll();
    void wsServer?.stop();
    void irohBridge?.stop();
    void bus.dispose();
  });
  ctx.inject(["approvalLedger", "estopStore"], (subCtx) => {
    injectedLedger = resolveService(subCtx, "approvalLedger");
    injectedEstopStore = resolveService(subCtx, "estopStore");
    if (injectedEstopStore) {
      const store = injectedEstopStore;
      const buffered = Array.from(pendingMemoryLatches.values());
      pendingMemoryLatches.clear();
      void (async () => {
        for (const entry of buffered) {
          const res = store.latch(entry);
          if (res && typeof res.then === "function") {
            await res;
          }
        }
        if (physicalSafety) {
          await physicalSafety.syncFromStore();
        }
      })().catch((err) => reportGatewayError(ctx, "physicalSafety.syncFromStore", err));
    }
    subCtx.effect?.(() => () => {
      injectedLedger = void 0;
      injectedEstopStore = void 0;
    });
  });
  ctx.inject(["tools"], (subCtx) => {
    if (!subCtx.tools) return;
    const bridge = new DshToolBridge(bus, subCtx.tools, config.agentToolMode ?? "lazy");
    const disposeBridge = bridge.start();
    const disposePreExec = attachDshPreExecuteHooks(subCtx, {
      bus,
      bridge,
      physicalSafety,
      getApprovalLedger: () => injectedLedger,
      getEstopStore: () => injectedEstopStore,
      requireDurableLedger: config.requireDurableLedger
    });
    subCtx.effect?.(() => () => {
      disposePreExec();
      disposeBridge();
    });
  });
  ctx.inject(["webServer", "connection", "connection.authentication"], (subCtx) => {
    if (!subCtx.webServer) return;
    const disposeHealth = subCtx.webServer.register({
      kind: "exact",
      path: "/api/workbench-gateway/health",
      auth: "required",
      handler: async (req, res, peer) => {
        if (!await admitOwnerRequest(resolveService(subCtx, "connection"), req, res, peer)) return;
        const connectedNodes = bus.listNodes();
        const byTransport = {};
        for (const node of connectedNodes) byTransport[node.transportKind] = (byTransport[node.transportKind] ?? 0) + 1;
        const irohStatus = irohBridge?.getStatus();
        const irohError = irohStatus?.error ?? transportErrors.iroh;
        writeJson3(res, 200, {
          ok: true,
          uptimeMs: Math.max(0, Date.now() - startedAt),
          registryVersion: bus.registryVersion,
          nodes: { total: connectedNodes.length, byTransport },
          transports: {
            stdio: { configured: (config.stdioNodes ?? []).length, errors: { ...transportErrors.stdio } },
            ws: { enabled: Boolean(wsServer), port: wsServer?.port ?? null, ...transportErrors.ws ? { error: transportErrors.ws } : {} },
            iroh: irohBridge ? { enabled: true, ready: Boolean(irohStatus?.endpointId), ...irohError ? { error: irohError } : {} } : { enabled: false }
          }
        });
      }
    });
    const disposePairing = irohBridge && irohPairingStore ? registerIrohPairingRoutes({
      webServer: subCtx.webServer,
      connection: () => resolveService(subCtx, "connection"),
      store: irohPairingStore,
      irohController: irohBridge
    }) : void 0;
    const disposeNodes = subCtx.webServer.register({
      kind: "prefix",
      path: "/api/workbench-gateway/nodes",
      auth: "required",
      handler: async (req, res, peer) => {
        if (!await admitOwnerRequest(resolveService(subCtx, "connection"), req, res, peer)) return;
        const tenantQuery = parseOptionalTenantQuery(req.url);
        if (!tenantQuery.ok) {
          return writeJson3(res, 400, { ok: false, code: "INVALID_TENANT_ID", error: "Invalid tenantId query parameter" });
        }
        const etag = `"v${bus.registryVersion}:${tenantQuery.tenantId ?? "*"}"`;
        if (req.headers?.["if-none-match"] === etag && !irohBridge) {
          res.writeHead(304, { "Cache-Control": "no-store", ETag: etag });
          return void res.end();
        }
        const body = { ok: true, nodes: bus.listNodes(tenantQuery.tenantId) };
        if (irohBridge) body.iroh = irohBridge.getStatus();
        writeJson3(res, 200, body, { ETag: etag });
      }
    });
    subCtx.effect?.(() => () => {
      disposePairing?.();
      disposeHealth();
      disposeNodes();
    });
  });
}
export {
  BusLivenessMonitor,
  BusStateEventStore,
  BusStreamRouter,
  DEFAULT_AGENT_PRINCIPAL,
  DEFAULT_MAX_CHANNELS,
  DEFAULT_MAX_EVENTS_PER_CHANNEL,
  DEFAULT_MAX_EVENT_RESUME_BATCH,
  DEFAULT_MAX_IDEMPOTENCY_KEYS,
  DEFAULT_MAX_STATE_ENTRIES,
  DEFAULT_MAX_TRACKED_STREAMS,
  DEFAULT_NORMAL_EVICT_TIMEOUT_MS,
  DEFAULT_NORMAL_PING_INTERVAL_MS,
  DEFAULT_PHYSICAL_WATCHDOG_TIMEOUT_MS,
  DEFAULT_STREAM_BACKPRESSURE_POLICY,
  DeviceCapabilityBus,
  DshToolBridge,
  IrohGatewayBridge,
  IrohPairingStore,
  MAX_PHYSICAL_WATCHDOG_TIMEOUT_MS,
  MAX_SANITIZED_DESCRIPTION_LENGTH,
  MAX_TOOL_OUTPUT_BYTES,
  StdioNodeHost,
  TenantWebManager,
  WORKBENCH_WS_SUBPROTOCOL,
  WsGatewayServer,
  WsServerTransport,
  admitDshRequest,
  admitOwnerRequest,
  apply,
  applyPairingOwnerAcl,
  attachDshPreExecuteHooks,
  buildMinimalEnvWhitelist,
  buildSanitizedChildEnv,
  cleanupDirectorySafe,
  cloneReadonlyCapability,
  cloneReadonlyManifest,
  computeCapabilityFingerprint,
  computeParamsSha256,
  createDshPreExecuteHooks,
  indexManifestCapabilities,
  isNodeIdAllowedForPeer,
  killProcessTree,
  makeScopedChannelKey,
  makeScopedNodeKey,
  makeScopedStateKey,
  name,
  normalizePairingEndpointId,
  parseDshCmdShim,
  registerIrohPairingRoutes,
  renderBoundedToolOutput,
  resolveDshCommand,
  resolvePairingWinSid,
  sanitizeUntrustedDescription,
  validateArgsAgainstSchema,
  validateTenantIdSegment
};
