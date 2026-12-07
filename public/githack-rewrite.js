/* ===== jsDelivr (GitHub) -> GitHack runtime rewriter =====
   Must run before anything else on the page. It:
   - rewrites any jsdelivr.net/gh/... URL passed to fetch, XHR, script/img/iframe/link src, setAttribute,
     innerHTML, document.write
   - downloads every script that ends up on GitHack, rewrites jsdelivr GitHub URLs inside its source,
     then runs the rewritten copy (so nested scripts get the same treatment, recursively)
   - rewrites jsdelivr GitHub URLs inside fetched text/JSON responses
   Change GITHACK to 'https://rawcdn.githack.com' for the production CDN (needs tags/commit hashes). */
(function () {
  'use strict';

  var GITHACK = 'https://raw.githack.com';
  var DEFAULT_REF = 'main'; // used for @latest or no version; falls back to "master" on a 404

  // https://cdn.jsdelivr.net/gh/USER/REPO@VERSION  ->  https://raw.githack.com/USER/REPO/VERSION
  // Only the prefix is swapped; the rest of the path is left untouched.
  var GH_RE = /(?:https?:)?\/\/(?:[\w-]+\.)?jsdelivr\.net\/gh\/([\w.-]+)\/([\w.-]+)(?:@([\w.+~^-]+))?/gi;

  function rewriteText(t) {
    if (typeof t !== 'string' || t.indexOf('jsdelivr') === -1) return t;
    return t.replace(GH_RE, function (_m, user, repo, ver) {
      return GITHACK + '/' + user + '/' + repo + '/' + (ver && ver !== 'latest' ? ver : DEFAULT_REF);
    });
  }

  function rw(v) {
    if (typeof v === 'string') return rewriteText(v);
    if (v instanceof URL) return new URL(rewriteText(v.href));
    return v;
  }

  /* ---------- fetch ---------- */
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      if (typeof input === 'string' || input instanceof URL) {
        input = rw(input);
      } else if (input && input.url && rewriteText(input.url) !== input.url) {
        input = new Request(rewriteText(input.url), input);
      }
    } catch (e) {}
    return origFetch.call(this, input, init);
  };

  // Rewrite URLs inside fetched text / JSON bodies
  var rp = Response.prototype;
  var origText = rp.text;
  rp.text = function () {
    return origText.call(this).then(rewriteText);
  };
  rp.json = function () {
    return origText.call(this).then(function (t) { return JSON.parse(rewriteText(t)); });
  };

  /* ---------- XMLHttpRequest ---------- */
  var xp = XMLHttpRequest.prototype;
  var origOpen = xp.open;
  xp.open = function () {
    var a = Array.prototype.slice.call(arguments);
    a[1] = rw(a[1]);
    return origOpen.apply(this, a);
  };
  ['responseText', 'response'].forEach(function (name) {
    var d = Object.getOwnPropertyDescriptor(xp, name);
    if (!d || !d.get) return;
    Object.defineProperty(xp, name, {
      configurable: true,
      enumerable: d.enumerable,
      get: function () {
        var v = d.get.call(this);
        return typeof v === 'string' ? rewriteText(v) : v;
      }
    });
  });

  /* ---------- element properties / attributes ---------- */
  var origScriptSrc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');

  function patchSetter(proto, prop) {
    var d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: d.enumerable,
      get: d.get,
      set: function (v) { d.set.call(this, v == null ? v : rw(String(v))); }
    });
  }
  [
    [HTMLScriptElement, 'src'], [HTMLScriptElement, 'text'],
    [HTMLImageElement, 'src'], [HTMLIFrameElement, 'src'],
    [HTMLLinkElement, 'href'], [HTMLAnchorElement, 'href'],
    [HTMLMediaElement, 'src'], [HTMLSourceElement, 'src'],
    [HTMLEmbedElement, 'src'], [HTMLObjectElement, 'data'],
    [Element, 'innerHTML']
  ].forEach(function (p) { patchSetter(p[0].prototype, p[1]); });

  var origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (typeof value === 'string' && /^(src|href|data|poster|srcset)$/i.test(name)) value = rewriteText(value);
    return origSetAttr.call(this, name, value);
  };

  var origIAH = Element.prototype.insertAdjacentHTML;
  Element.prototype.insertAdjacentHTML = function (pos, html) {
    return origIAH.call(this, pos, rw(html));
  };

  ['write', 'writeln'].forEach(function (n) {
    var o = Document.prototype[n];
    Document.prototype[n] = function () {
      return o.apply(this, Array.prototype.map.call(arguments, rw));
    };
  });

  /* ---------- script loader (the recursive part) ---------- */
  var GITHACK_HOST = /^https:\/\/raw(?:cdn)?\.githack\.com\//;

  function needsLoader(el) {
    return el instanceof HTMLScriptElement &&
      !el.__ugsDone &&
      el.type !== 'module' &&
      GITHACK_HOST.test(el.src || '');
  }

  function fetchScriptText(url) {
    return origFetch(url).then(function (r) {
      if (r.ok) return origText.call(r);
      var alt = url.replace(/^(https:\/\/raw(?:cdn)?\.githack\.com\/[^\/]+\/[^\/]+\/)main(?=\/|$)/, '$1master');
      if (r.status === 404 && alt !== url) {
        return origFetch(alt).then(function (r2) {
          if (!r2.ok) throw new Error('HTTP ' + r2.status);
          return origText.call(r2);
        });
      }
      throw new Error('HTTP ' + r.status);
    });
  }

  // Download the script, rewrite jsdelivr GitHub URLs inside it, and point the element at the rewritten copy.
  function prepare(el) {
    el.__ugsDone = true;
    var url = el.src;
    return fetchScriptText(url).then(function (code) {
      var blob = new Blob([rewriteText(code) + '\n//# sourceURL=' + url], { type: 'text/javascript' });
      origScriptSrc.set.call(el, URL.createObjectURL(blob));
    }).catch(function (err) {
      // Fall back to loading the GitHack URL directly (API-level hooks above still apply at runtime)
      console.warn('[githack] could not pre-process', url, err);
    });
  }

  // Delay inserting a script into the DOM until it has been rewritten
  function wrapInsert(proto, name) {
    var orig = proto[name];
    if (!orig) return;
    proto[name] = function () {
      var args = arguments, self = this, pending = [];
      for (var i = 0; i < args.length; i++) if (needsLoader(args[i])) pending.push(args[i]);
      if (!pending.length) return orig.apply(self, args);
      Promise.all(pending.map(prepare)).then(function () { orig.apply(self, args); });
      return args[0];
    };
  }
  ['appendChild', 'insertBefore', 'replaceChild'].forEach(function (n) { wrapInsert(Node.prototype, n); });
  ['append', 'prepend', 'before', 'after'].forEach(function (n) { wrapInsert(Element.prototype, n); });

  window.__githack = { rewriteText: rewriteText, fetchScriptText: fetchScriptText };
})();
