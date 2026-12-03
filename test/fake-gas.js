// Minimal in-memory stand-ins for the Google Apps Script services Code.js uses, so the real backend
// can run in Node tests and in test/mock.html. Only what Code.js calls; not a general emulator.
(function (root) {
  function makeGAS(opts) {
    opts = opts || {};
    var sha256 = opts.sha256;   // (string) -> array of byte values 0..255
    var b64enc = opts.b64enc, b64dec = opts.b64dec;
    var uuid = opts.uuid || function () { return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function () { return (Math.random() * 16 | 0).toString(16); }); };
    var outbox = [], held = false, n = 0;

    // Sheets stores what you'd get by typing: leading ' forces text, numeric-looking strings become numbers (loses leading zeros!).
    function conv(v) {
      if (typeof v !== 'string') return v;
      if (v[0] === "'") return v.slice(1);
      if (/^[+-]?\d+(\.\d+)?$/.test(v)) return Number(v);
      if (v[0] === '=') throw new Error('Formula written to sheet: ' + v);
      return v;
    }
    function Sheet(name) { this.name = name; this.rows = []; }
    Sheet.prototype = {
      getName: function () { return this.name; },
      getLastRow: function () { return this.rows.length; },
      getLastColumn: function () { return this.rows.reduce(function (m, r) { return Math.max(m, r.length); }, 0); },
      appendRow: function (a) { this.rows.push(a.map(conv)); return this; },
      getRange: function (r, c, nr, nc) { return new Range(this, r, c, nr || 1, nc || 1); },
      deleteRow: function (r) { this.rows.splice(r - 1, 1); },
      setFrozenRows: function () {}, hideSheet: function () {}, setColumnWidths: function () {}
    };
    function Range(s, r, c, nr, nc) { this.s = s; this.r = r; this.c = c; this.nr = nr; this.nc = nc; }
    Range.prototype = {
      getValues: function () {
        var out = [];
        for (var i = 0; i < this.nr; i++) {
          var row = this.s.rows[this.r - 1 + i] || [], o = [];
          for (var j = 0; j < this.nc; j++) o.push(row[this.c - 1 + j] === undefined ? '' : row[this.c - 1 + j]);
          out.push(o);
        }
        return out;
      },
      setValue: function (v) {
        while (this.s.rows.length < this.r) this.s.rows.push([]);
        this.s.rows[this.r - 1][this.c - 1] = conv(v);
        return this;
      },
      setValues: function (rows) {
        var self = this;
        rows.forEach(function (row, i) { row.forEach(function (v, j) { new Range(self.s, self.r + i, self.c + j, 1, 1).setValue(v); }); });
        return this;
      },
      setFontWeight: function () { return this; },
      createTextFinder: function (text) {
        var self = this, t = String(text).toLowerCase();
        var hits = function () {
          var out = [];
          self.getValues().forEach(function (row, i) {
            row.forEach(function (v, j) { if (String(v).toLowerCase() === t) out.push({ getRow: function () { return self.r + i; }, getColumn: function () { return self.c + j; } }); });
          });
          return out;
        };
        return { matchEntireCell: function () { return this; }, findNext: function () { return hits()[0] || null; }, findAll: hits };
      }
    };
    var sheets = {};
    var ss = {
      getSheetByName: function (nm) { return sheets[nm] || null; },
      insertSheet: function (nm) { return (sheets[nm] = new Sheet(nm)); },
      getSheets: function () { return Object.keys(sheets).map(function (k) { return sheets[k]; }); },
      deleteSheet: function (s) { delete sheets[s.name]; }
    };
    var store = function () {
      var m = {};
      return {
        get: function (k) { return k in m ? m[k] : null; }, put: function (k, v) { m[k] = String(v); }, remove: function (k) { delete m[k]; },
        getAll: function (ks) { var o = {}; ks.forEach(function (k) { if (k in m) o[k] = m[k]; }); return o; },
        getProperty: function (k) { return k in m ? m[k] : null; }, setProperty: function (k, v) { m[k] = String(v); },
        setProperties: function (o) { Object.keys(o).forEach(function (k) { m[k] = String(o[k]); }); },
        deleteProperty: function (k) { delete m[k]; }, getProperties: function () { return Object.assign({}, m); }
      };
    };
    var cache = store(), props = store(), files = {};
    function blob(bytes, mime, name) { return { bytes: bytes, mime: mime, name: name, getBytes: function () { return bytes; }, getContentType: function () { return mime; } }; }
    function File(b) {
      this.id = 'F' + (++n); this.b = b; this.desc = '';
      files[this.id] = this;
    }
    File.prototype = {
      getId: function () { return this.id; }, getName: function () { return this.b.name; }, getMimeType: function () { return this.b.mime; },
      setDescription: function (d) { this.desc = d; }, getDescription: function () { return this.desc; },
      getBlob: function () { return this.b; }, getThumbnail: function () { return /^image/.test(this.b.mime) ? blob([1, 2, 3], 'image/png', 't') : null; }
    };
    var folder = { getId: function () { return 'FOLDER'; }, createFile: function (b) { return new File(b); } };
    var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var p2 = function (x) { return ('0' + x).slice(-2); };

    return {
      outbox: outbox, sheets: sheets, files: files,
      SpreadsheetApp: {
        getActive: function () { return ss; }, getActiveSpreadsheet: function () { return ss; },
        newCellImage: function () { var b = { setSourceUrl: function (u) { b.url = u; return b; }, setAltTextTitle: function () { return b; }, build: function () { return { cellImage: b.url }; } }; return b; }
      },
      CacheService: { getScriptCache: function () { return cache; } },
      PropertiesService: { getScriptProperties: function () { return props; } },
      LockService: { getScriptLock: function () { return { hasLock: function () { return held; }, waitLock: function () { held = true; }, releaseLock: function () { held = false; } }; } },
      Utilities: {
        DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
        getUuid: uuid, sleep: function () {},
        computeDigest: function (alg, s) { return sha256(String(s)).map(function (b) { return b > 127 ? b - 256 : b; }); },
        base64Encode: function (x) { return b64enc(x); }, base64Decode: function (s) { return b64dec(s); },
        base64EncodeWebSafe: function (x) { return b64enc(x).replace(/\+/g, '-').replace(/\//g, '_'); },
        newBlob: blob,
        formatDate: function (d, tz, f) {
          return f.replace('yyyy', d.getFullYear()).replace('yy', String(d.getFullYear()).slice(2)).replace('MMM', MONTHS[d.getMonth()])
            .replace('MM', p2(d.getMonth() + 1)).replace('dd', p2(d.getDate())).replace('EEE', DAYS[d.getDay()]).replace(/\bd\b/, d.getDate());
        }
      },
      DriveApp: {
        createFolder: function () { return folder; }, getFolderById: function () { return folder; },
        getFileById: function (id) { if (!files[id]) throw new Error('No file ' + id); return files[id]; }
      },
      MailApp: { sendEmail: function (to, subject, body, o) { outbox.push({ to: to, subject: subject, body: body, opts: o || {} }); } },
      ContentService: { MimeType: { JSON: 'json' }, createTextOutput: function (s) { return { body: s, setMimeType: function () { return this; } }; } },
      UrlFetchApp: { fetch: function () { return { getContentText: function () { return '{}'; } }; }, fetchAll: function () { return []; } },
      ScriptApp: { getProjectTriggers: function () { return []; }, deleteTrigger: function () {}, newTrigger: function () { var t = { timeBased: function () { return t; }, everyMinutes: function () { return t; }, create: function () { return t; } }; return t; } }
    };
  }
  if (typeof module !== 'undefined') module.exports = makeGAS; else root.makeGAS = makeGAS;
})(this);
