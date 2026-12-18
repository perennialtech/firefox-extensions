// No dependencies, real extension scripts executed in isolated VM worlds.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function load(name, context) {
  vm.runInNewContext(fs.readFileSync(__dirname + '/' + name, 'utf8'), context, {
    filename: name
  });
}

function response(status = 200, data = { code: 200, about_account: { based_in: 'Japan', location_accurate: true, created_country_accurate: true } }, headers = {}) {
  return { ok: status >= 200 && status < 300, status,
    headers: new Headers(headers), json: async () => data };
}

function backgroundFixture(fetchImpl = async () => response(), storage = {}) {
  const calls = [], handlers = [];
  const browser = {
    storage: { local: {
      async get(keys) {
        return Object.fromEntries((Array.isArray(keys) ? keys : [keys])
          .map(key => [key, storage[key]]));
      },
      async set(value) { Object.assign(storage, value); }
    } },
    runtime: { onMessage: { addListener(fn) { handlers.push(fn); } } }
  };
  load('background.js', {
    browser, Headers, AbortController, Date, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return fetchImpl(url, options);
    }
  });
  async function send(username, priority = false, refresh = false) {
    return handlers[0]({ type: 'lookup', username, priority, refresh });
  }
  const sendId = userId => handlers[0]({ type: 'lookup-id', userId });
  return { browser, storage, calls, send, sendId };
}

async function waitFor(predicate, ms = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function contrastRatio(foreground, background) {
  function luminance(hex) {
    const channels = hex.match(/[0-9a-f]{2}/gi).map(channel => {
      const value = parseInt(channel, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  }
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('FxTwitter about endpoint, no cookies, country and accuracy returned', async () => {
  const f = backgroundFixture();
  assert.equal(JSON.stringify(await f.send('alice')), JSON.stringify({
    success: true, country: 'Japan', accurate: true, createdCountryAccurate: true, source: null
  }));
  assert.equal(f.calls[0].url, 'https://api.fxtwitter.com/2/profile/alice/about');
  assert.equal(f.calls[0].options.credentials, 'omit');
  assert.equal(f.calls[0].options.referrerPolicy, 'no-referrer');
  assert.equal(f.calls[0].options.method, 'GET');
  assert.equal(f.calls[0].options.headers, undefined);
  await waitFor(() => !!f.storage['fxtwitter-locations-v1']?.alice);
  assert.equal(f.storage['fxtwitter-locations-v1'].alice.country, 'Japan');
});

test('older cache entries refresh once and preserve source and accuracy across restarts', async () => {
  const key = 'fxtwitter-locations-v1';
  const storage = {
    [key]: { alice: { country: 'Japan', accurate: true, expires: Date.now() + 60000 } }
  };
  const f = backgroundFixture(async () => response(200, { code: 200, about_account: {
    based_in: 'Japan', created_country_accurate: false, source: ' United States App Store '
  } }), storage);
  const expected = {
    success: true, country: 'Japan', accurate: null,
    createdCountryAccurate: false, source: 'United States App Store'
  };
  assert.deepEqual({ ...await f.send('alice') }, {
    success: true, country: 'Japan', accurate: true, createdCountryAccurate: null, source: null,
    refresh: true
  });
  assert.equal(f.calls.length, 0);
  assert.deepEqual({ ...await f.send('alice', false, true) }, expected);
  assert.equal(f.calls.length, 1);
  await waitFor(() => storage[key]?.alice?.source === expected.source);
  const restart = backgroundFixture(undefined, storage);
  assert.deepEqual({ ...await restart.send('alice') }, expected);
  assert.equal(restart.calls.length, 0);
});

test('legacy cached locations survive a failed refresh and service cooldown', async () => {
  const storage = {
    'fxtwitter-locations-v1': {
      alice: { country: 'Japan', accurate: true, expires: Date.now() + 60000 }
    }
  };
  const f = backgroundFixture(async () => response(429, { code: 429 }), storage);
  const expected = {
    success: true, country: 'Japan', accurate: true, createdCountryAccurate: null, source: null
  };
  assert.deepEqual({ ...await f.send('alice', false, true) }, expected);
  assert.deepEqual({ ...await f.send('alice') }, expected);
  assert.equal((await f.send('uncached')).success, false);
  assert.equal(f.calls.length, 1);
  assert.equal(storage['fxtwitter-locations-v1'].alice.country, 'Japan');
});

test('an empty metadata refresh does not replace an unexpired legacy location', async () => {
  const expires = Date.now() + 60000;
  const storage = {
    'fxtwitter-locations-v1': {
      alice: { country: 'Japan', accurate: true, expires }
    }
  };
  const f = backgroundFixture(async () => response(200, { code: 200 }), storage);
  assert.deepEqual({ ...await f.send('alice', false, true) }, {
    success: true, country: 'Japan', accurate: true, createdCountryAccurate: null, source: null
  });
  assert.equal(f.calls.length, 1);
  assert.equal(storage['fxtwitter-locations-v1'].alice.expires, expires);
});

test('case-insensitive handle cache avoids repeat requests', async () => {
  const f = backgroundFixture();
  assert.equal((await f.send('ALICE')).country, 'Japan');
  assert.equal((await f.send('Alice')).country, 'Japan');
  assert.equal(f.calls.length, 1);
});

test('coalesces concurrent lookups across tabs', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = backgroundFixture(async () => { await gate; return response(); });
  const first = f.send('bob');
  const second = f.send('bob');
  await waitFor(() => f.calls.length === 1);
  release();
  const values = await Promise.all([first, second]);
  assert.equal(values[0].country, 'Japan');
  assert.equal(values[1].country, 'Japan');
  assert.equal(f.calls.length, 1);
});

test('invalid handles are rejected before any request', async () => {
  const f = backgroundFixture();
  for (const handle of ['', '../secret', 'name/status/1', 'x'.repeat(16)]) {
    assert.equal(await f.send(handle), undefined);
  }
  assert.equal(f.calls.length, 0);
});

test('immutable X IDs preserve precision and only coalesce concurrent lookups', async () => {
  const id = '9007199254740993';
  const storage = {
    'fxtwitter-locations-v1': { ['id:' + id]: {
      country: 'Japan', accurate: true, createdCountryAccurate: true, source: null,
      expires: Date.now() + 60000
    } }
  };
  const f = backgroundFixture(async () => response(200, { code: 200, about_account: {
    based_in: 'India'
  } }), storage);
  for (const invalid of [undefined, '', '-1', 'a123', '12/about', 123]) {
    assert.equal(await f.sendId(invalid), undefined);
  }
  const results = await Promise.all([f.sendId(id), f.sendId(id)]);
  assert.deepEqual(results.map(result => result.country), ['India', 'India']);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.sendId(id)).country, 'India');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url, 'https://api.fxtwitter.com/2/profile/id:' + id + '/about');
});

test('missing about metadata caches a valid empty answer', async () => {
  const f = backgroundFixture(async () => response(200, { code: 200, message: 'OK' }));
  const result = await f.send('alice');
  assert.equal(result.success, true);
  assert.equal(result.country, null);
  await f.send('alice');
  assert.equal(f.calls.length, 1);
});

test('HTTP 200 with API error is not cached as an empty account', async () => {
  const f = backgroundFixture(async () => response(200, { code: 500, message: 'Upstream error' }));
  assert.equal((await f.send('alice')).success, false);
  assert.equal((await f.send('alice')).success, false);
  assert.equal(f.calls.length, 2);
});

test('HTTP 429 pauses the service and persists cooldown across background restarts', async () => {
  const f = backgroundFixture(async () => response(429, { code: 429 }, { 'retry-after': '40' }));
  const value = await f.send('alice');
  assert.equal(value.success, false);
  assert.ok(value.retryAt - Date.now() > 39000);
  const next = await f.send('bob');
  assert.equal(next.retryAt, value.retryAt);
  assert.equal(f.calls.length, 1);
  const again = backgroundFixture(async () => response(), f.storage);
  const afterRestart = await again.send('carol');
  assert.equal(afterRestart.retryAt, value.retryAt);
  assert.equal(again.calls.length, 0);
});


// Layout fixture mirrors X's regular User-Name, quoted-post User-Name
// (plain name/handle without links), and UserCell account and biography DOM.
function contentFixture(options = {}) {
  const calls = [], listeners = new Map(), badges = new Map();
  const accounts = options.accounts || [
    { handle: 'Alice', name: 'Alice', type: 'User-Name' },
    { handle: 'Bob', name: 'Bob', type: 'User-Name' },
    { handle: 'Carol', name: 'Carol', type: 'User-Name', offscreen: true }
  ];
  const locations = options.locations || {};
  const rows = [], links = [], containers = [], handleLinks = [], bioRows = [];
  const profileBio = [];

  function element(attrs = {}) {
    return {
      ...attrs,
      dataset: attrs.dataset || {}, style: attrs.style || {},
      parentElement: null,
      get firstChild() { return this.children?.[0] || null; },
      get firstElementChild() { return this.children?.[0] || null; },
      get nextElementSibling() {
        const children = this.parentElement?.children || [];
        return children[children.indexOf(this) + 1] || null;
      },
      get nextSibling() { return this.nextElementSibling; },
      get previousElementSibling() {
        const children = this.parentElement?.children || [];
        return children[children.indexOf(this) - 1] || null;
      },
      remove() {
        const children = this.parentElement?.children || [];
        const index = children.indexOf(this);
        if (index >= 0) children.splice(index, 1);
        this.parentElement = null;
      },
      insertBefore(child, anchor) {
        this.insertions = (this.insertions || 0) + 1;
        if (child.parentElement) child.remove();
        const children = this.children ||= [];
        const index = anchor ? children.indexOf(anchor) : children.length;
        children.splice(index < 0 ? children.length : index, 0, child);
        child.parentElement = this;
      },
      getAttribute(key) { return this.attrs?.[key] ?? null; },
      setAttribute(key, value) { (this.attrs ||= {})[key] = value; },
      removeAttribute(key) { if (this.attrs) delete this.attrs[key]; }
    };
  }
  const bounds = acct => acct.offscreen
    ? { top: 1500, bottom: 1520, left: 0, right: 80 }
    : { top: 40, bottom: 60, left: 0, right: 80 };

  for (const acct of accounts) {
    const display = element({
      attrs: acct.quoted ? { dir: 'ltr' } : { href: '/' + acct.handle, role: 'link' },
      textContent: acct.name,
      querySelectorAll(selector) {
        return selector === 'img[alt]' && acct.nameEmojiAlt
          ? [{ getAttribute: () => acct.nameEmojiAlt }] : [];
      },
      getBoundingClientRect: () => bounds(acct)
    });
    const handle = element({
      attrs: acct.quoted ? { tabindex: '-1' } :
        { href: '/' + acct.handle, role: 'link', tabindex: '-1' },
      textContent: '@' + acct.handle
    });
    const avatar = element({
      attrs: { href: '/' + acct.handle, role: 'link', tabindex: '-1' },
      textContent: ''
    });
    const row = {
      style: {}, attrs: {},
      setAttribute(name, value) { this.attrs[name] = value; },
      removeAttribute(name) { delete this.attrs[name]; },
      children: [display],
      insertions: 0,
      insertBefore(child, anchor) {
        this.insertions++;
        if (child.parentElement) child.remove();
        const at = anchor ? this.children.indexOf(anchor) : this.children.length;
        this.children.splice(at < 0 ? this.children.length : at, 0, child);
        child.parentElement = this;
        badges.set(acct.handle, child);
      }
    };
    display.parentElement = row;
    const mentions = (acct.bio || []).map(name => {
      const link = element({
        attrs: { href: '/' + name, role: 'link' },
        textContent: '@' + name,
        getBoundingClientRect: () => bounds(acct)
      });
      const wrapper = element({ children: [link] });
      const inlineRow = {
        style: {}, children: [wrapper], insertions: 0,
        insertBefore(child, anchor) {
          this.insertions++;
          if (child.parentElement) child.remove();
          const index = anchor ? this.children.indexOf(anchor) : this.children.length;
          this.children.splice(index < 0 ? this.children.length : index, 0, child);
          child.parentElement = this;
        }
      };
      link.parentElement = wrapper;
      wrapper.parentElement = inlineRow;
      return { link, row: inlineRow, name };
    });
    const bioLinks = mentions.map(item => item.link);
    bioRows.push(mentions);
    const allLinks = acct.quoted ? [] : [avatar, display, handle, ...bioLinks];
    const container = {
      type: acct.type,
      getAttribute(name) {
        return name === 'data-testid' ? acct.type : null;
      },
      matches() { return true; },
      querySelectorAll(selector) {
        if (selector === 'a[href]') return allLinks;
        if (selector === 'div[dir="auto"] a[href]') return bioLinks;
        if (selector === '[tabindex="-1"]') return acct.quoted ? [handle] : [];
        if (selector === 'div[dir="ltr"]') return acct.quoted
          ? [display, element({ textContent: '@' + acct.handle }),
            element({ textContent: '9h' })] : [];
        if (selector === '[data-x-account-flag]') {
          return [
            ...row.children.filter(x => x.dataset?.xAccountFlag === 'true'),
            ...mentions.flatMap(item => item.row.children.filter(x => x.dataset?.xAccountFlag === 'true'))
          ];
        }
        return [];
      }
    };
    display.closest = selector => selector === '[data-testid="UserCell"]' &&
      acct.type === 'UserCell' ? container : null;
    containers.push(container);
    rows.push(row);
    links.push(display);
    handleLinks.push(handle);
  }
  if (options.profileDescription) {
    for (const { href, text } of options.profileDescription) {
      const link = element({
        attrs: { href, role: 'link' },
        textContent: text,
        getBoundingClientRect: () => bounds({})
      });
      const wrapper = element({ children: [link] });
      link.parentElement = wrapper;
      profileBio.push({ link, wrapper });
    }
    containers.push({
      matches() { return true; },
      getAttribute(name) { return name === 'data-testid' ? 'UserDescription' : null; },
      querySelectorAll(selector) {
        return selector === 'a[href]' ? profileBio.map(({ link }) => link) : [];
      }
    });
  }
  for (const [id, data] of Object.entries(options.extraRecords || {})) {
    records.set(id, { __id: id, ...data });
  }

  const document = {
    documentElement: { clientHeight: 800, clientWidth: 900 },
    visibilityState: 'visible',
    cookie: options.autoBlock?.cookie || 'twid=u%3D1',
    querySelectorAll: selector => selector.startsWith('[data-testid=') &&
      !selector.includes(' > ') ? containers : [],
    addEventListener(name, fn) { listeners.set(name, fn); },
    createElement: () => element({ textContent: '' })
  };
  const window = {
    innerHeight: 800, innerWidth: 900,
    addEventListener(name, fn) { listeners.set(name, fn); }
  };
  const browser = {
    runtime: {
      async sendMessage(message) {
        calls.push(message);
        if (message.type === 'lookup-id') return options.autoBlock.idLookup(message.userId);
        if (options.lookup) return options.lookup(message);
        return {
          success: true,
          country: Object.hasOwn(locations, message.username)
            ? locations[message.username] : 'Japan',
          accurate: true, createdCountryAccurate: true
        };
      }
    }
  };
  const blocks = [];
  let settingsChanged;
  if (options.autoBlock) {
    const profiles = options.autoBlock.profiles;
    const users = {
      selectViewerUser: () => profiles.viewer,
      select: (_, id) => Object.values(profiles).find(user => user.id_str === id),
      block: id => id
    };
    const store = { getState: () => profiles, async dispatch(id) {
      if (options.autoBlock.dispatch) await options.autoBlock.dispatch(id);
      users.select(profiles, id).blocking = true;
      blocks.push(id);
    } };
    function require() { return { users }; }
    require.m = { 1: () => ({ context: 'ACTION_BLOCK', selectViewerUser: null }) };
    window.wrappedJSObject = {
      webpackChunk_twitter_responsive_web: { push: chunk => chunk[2](require) }
    };
    for (const [i, link] of links.entries()) {
      const rendered = options.autoBlock.renderedProfiles || profiles;
      const profile = rendered[Array.isArray(rendered) ? i : accounts[i].handle.toLowerCase()];
      link.wrappedJSObject = { '__reactFiber$test': {
        memoizedProps: profile && { userData: { userId: profile.id_str, screenName: profile.screen_name } },
        return: { memoizedProps: { value: { store } } }
      } };
      link.checkVisibility = ({ opacityProperty }) => !opacityProperty || !accounts[i].transparent;
    }
    browser.storage = {
      local: { async get(defaults) { return { ...defaults, ...options.autoBlock.settings }; } },
      onChanged: { addListener(fn) { settingsChanged = fn; } }
    };
  }
  load('content.js', {
    document, window, browser, Date: options.autoBlock?.clock || Date, Intl, URL,
    cloneInto: value => value,
    setTimeout: options.autoBlock?.setTimeout || setTimeout, clearTimeout,
    location: { origin: 'https://x.com', href: 'https://x.com/home' },
    MutationObserver: class { observe() {} }
  });
  const badge = index => rows[index].children.find(node => node.dataset?.xAccountFlag);
  return { calls, listeners, links, handleLinks, rows, containers,
    badges, badge, bioRows, profileBio, blocks, settingsChanged, document };
}

test('enabled auto-block includes uncertain locations and verifies the exact X identity', async () => {
  const handles = ['Viewer', 'Uncertain', 'Reused', 'AlreadyBlocked', 'Offscreen', 'Outside', 'Transparent'];
  const f = contentFixture({
    accounts: handles.map((handle, i) => ({
      handle, name: handle, type: 'User-Name', offscreen: i === 4, transparent: i === 6
    })),
    locations: Object.fromEntries(handles.map(handle => [
      handle.toLowerCase(), handle === 'Outside' ? 'Japan' : 'India'
    ])),
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: Object.fromEntries(handles.map((handle, i) => [handle.toLowerCase(), {
        screen_name: handle, id_str: String(i + 1), blocking: i === 3
      }])),
      idLookup: id => ({ success: true, country: id === '2' ? 'Pakistan' : 'Japan' })
    }
  });
  await waitFor(() => f.blocks.length === 1 &&
    f.calls.some(call => call.type === 'lookup-id' && call.userId === '3'));
  f.listeners.get('scroll')();
  await waitFor(() => handles.every((_, i) => f.badge(i)));
  assert.deepEqual(f.blocks, ['2']);
  assert.deepEqual(f.calls.filter(call => call.type === 'lookup-id').map(call => call.userId).sort(), ['2', '3']);
});

test('auto-block retries when X viewer state becomes available after the first scan', async () => {
  const profiles = {
    alice: { screen_name: 'Alice', id_str: '2' }
  };
  const f = contentFixture({
    accounts: [{ handle: 'Alice', name: 'Alice', type: 'User-Name' }],
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles,
      idLookup: () => ({ success: true, country: 'India' })
    }
  });
  await waitFor(() => f.badge(0));
  assert.equal(f.calls.some(call => call.type === 'lookup-id'), false);

  profiles.viewer = { screen_name: 'Viewer', id_str: '1' };
  f.listeners.get('scroll')();
  await waitFor(() => f.blocks.length === 1);
  assert.deepEqual(f.blocks, ['2']);
});

test('automatic blocking and amber highlighting are off without saved settings', async () => {
  const f = contentFixture({
    accounts: [{ handle: 'Alice', name: 'Alice' }, { handle: 'Bob', name: 'Bob' }],
    lookup: ({ username }) => ({
      success: true, country: username === 'alice' ? 'India' : 'Japan',
      createdCountryAccurate: true, source: 'India App Store'
    }),
    autoBlock: {
      settings: {},
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' },
        bob: { id_str: '3', screen_name: 'Bob' }
      },
      idLookup: () => { throw new Error('unexpected ID lookup'); }
    }
  });
  await waitFor(() => f.badge(0) && f.badge(1));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(f.blocks, []);
  assert.equal(f.calls.some(call => call.type === 'lookup-id'), false);
  assert.equal(f.badge(0).style.backgroundColor, '#fca5a5');
  assert.equal(f.badge(1).style.backgroundColor, '#f5f5f5');
});

test('one opt-in blocks either display-name symbol without location lookups', async () => {
  const accounts = [
    { handle: 'Viewer', name: 'Viewer' },
    { handle: 'FlagText', name: 'Hello 🏳️‍⚧️' },
    { handle: 'SymbolText', name: '⚧️ Hello' },
    { handle: 'FlagImage', name: 'Flag', nameEmojiAlt: '🏳️‍⚧️' },
    { handle: 'SymbolImage', name: 'Symbol', nameEmojiAlt: '⚧️' },
    { handle: 'Plain', name: 'Hello' },
    { handle: 'Hidden', name: '⚧️', offscreen: true }
  ].map(account => ({ type: 'User-Name', ...account }));
  const f = contentFixture({
    accounts,
    locations: Object.fromEntries(accounts.map(account => [account.handle.toLowerCase(), 'Japan'])),
    autoBlock: {
      settings: { autoBlockNameSymbols: true },
      profiles: Object.fromEntries(accounts.map((account, i) => [account.handle.toLowerCase(), {
        screen_name: account.handle, id_str: String(i + 1)
      }])),
      idLookup: () => { throw new Error('name-only blocking must not fetch location IDs'); }
    }
  });
  await waitFor(() => f.blocks.length === 4);
  assert.deepEqual(f.blocks.sort(), ['2', '3', '4', '5']);
  assert.equal(f.calls.some(call => call.type === 'lookup-id'), false);
});

test('a prior location check does not delay a newly matching display name', async () => {
  const f = contentFixture({
    accounts: [{ handle: 'Alice', name: 'Alice', type: 'User-Name' }],
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true, autoBlockNameSymbols: true },
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' }
      },
      idLookup: () => ({ success: true, country: 'Japan', accurate: true,
        createdCountryAccurate: true })
    }
  });
  await waitFor(() => f.calls.some(call => call.type === 'lookup-id'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.blocks, []);
  f.links[0].textContent = 'Alice ⚧️';
  f.listeners.get('scroll')();
  await waitFor(() => f.blocks.length === 1);
  assert.deepEqual(f.blocks, ['2']);
});

test('options default to blocking and highlight off and retain opt-in choices', async () => {
  const saved = {};
  function optionsFixture() {
    const inputs = Object.fromEntries(['highlightUncertain', 'autoBlockSouthAsia',
      'autoBlockNameSymbols', 'autoBlockUncertain']
      .map(id => [id, { id, checked: false, disabled: true, addEventListener(_, callback) {
        this.onChange = callback;
      } }]));
    const status = { textContent: '' };
    load('options.js', {
      document: { getElementById: id => id === 'status' ? status : inputs[id] },
      browser: { storage: { local: {
        async get(defaults) { return { ...defaults, ...saved }; },
        async set(value) { Object.assign(saved, value); }
      } } }
    });
    return inputs;
  }
  const inputs = optionsFixture();
  await waitFor(() => !inputs.highlightUncertain.disabled);
  assert.equal(inputs.highlightUncertain.checked, false);
  assert.equal(inputs.autoBlockSouthAsia.checked, false);
  assert.equal(inputs.autoBlockNameSymbols.checked, false);
  assert.equal(inputs.autoBlockNameSymbols.disabled, false);
  assert.equal(inputs.autoBlockUncertain.checked, true);
  assert.equal(inputs.autoBlockUncertain.disabled, true);

  inputs.autoBlockSouthAsia.checked = true;
  await inputs.autoBlockSouthAsia.onChange();
  inputs.highlightUncertain.checked = true;
  await inputs.highlightUncertain.onChange();
  inputs.autoBlockNameSymbols.checked = true;
  await inputs.autoBlockNameSymbols.onChange();
  assert.deepEqual(saved, {
    autoBlockSouthAsia: true, highlightUncertain: true, autoBlockNameSymbols: true
  });

  const reloaded = optionsFixture();
  await waitFor(() => !reloaded.highlightUncertain.disabled);
  assert.equal(reloaded.autoBlockSouthAsia.checked, true);
  assert.equal(reloaded.highlightUncertain.checked, true);
  assert.equal(reloaded.autoBlockNameSymbols.checked, true);
  assert.equal(reloaded.autoBlockUncertain.disabled, false);
});

test('uncertain location option names the South Asian scope', () => {
  const html = fs.readFileSync(__dirname + '/options.html', 'utf8');
  assert.match(html, /id="autoBlockUncertain"[^>]*> Include accounts reported in South Asia with unconfirmed location or creation-country data, or connecting from South Asia with an unconfirmed location<\/label>/);
});

test('auto-block only checks accounts the handle lookup already selects', async () => {
  const cases = {
    japan: { country: 'Japan', accurate: true, createdCountryAccurate: true, source: 'United States App Store' },
    viaindia: { country: 'Japan', createdCountryAccurate: true, source: 'India App Store' },
    confirmedviaindia: { country: 'Japan', accurate: true, createdCountryAccurate: true, source: 'India App Store' },
    uncertainjapan: { country: 'Japan', createdCountryAccurate: true, source: 'Japan App Store' },
    viasouthasia: { country: 'East Asia', createdCountryAccurate: true, source: 'South Asia App Store' },
    createdonly: { country: 'Japan', accurate: true, createdCountryAccurate: false, source: 'India App Store' }
  };
  const handles = ['Viewer', ...Object.keys(cases)];
  const f = contentFixture({
    accounts: handles.map(handle => ({ handle, name: handle, type: 'User-Name' })),
    lookup: ({ username }) => ({ success: true, country: 'Japan', ...cases[username] }),
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: Object.fromEntries(handles.map((handle, i) => [handle.toLowerCase(), {
        screen_name: handle, id_str: String(i + 1)
      }])),
      idLookup: id => ({ success: true, ...Object.values(cases)[Number(id) - 2] })
    }
  });
  await waitFor(() => f.blocks.length === 2);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(f.blocks.sort(), ['3', '6']);
  assert.deepEqual(f.calls.filter(call => call.type === 'lookup-id').map(call => call.userId).sort(), ['3', '6']);
});

test('excluding uncertain accounts ignores South Asian connection sources', async () => {
  const f = contentFixture({
    lookup: () => ({ success: true, country: 'Japan', createdCountryAccurate: true, source: 'India App Store' }),
    autoBlock: {
      settings: { autoBlockSouthAsia: true, autoBlockUncertain: false },
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' },
        bob: { id_str: '3', screen_name: 'Bob' }
      },
      idLookup: () => { throw new Error('unexpected ID lookup'); }
    }
  });
  await waitFor(() => f.badge(0) && f.badge(1));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(f.blocks, []);
  assert.equal(f.calls.some(call => call.type === 'lookup-id'), false);
  assert.equal(f.badge(0).textContent, '🇯🇵 JPN via IND');
});

test('the amber highlight for unconfirmed locations can be enabled', async () => {
  const settings = {};
  const f = contentFixture({
    lookup: () => ({ success: true, country: 'Japan', createdCountryAccurate: true, source: 'Web' }),
    autoBlock: { settings, profiles: { viewer: { id_str: '1', screen_name: 'Viewer' } } }
  });
  await waitFor(() => f.badge(0)?.style.backgroundColor === '#f5f5f5');
  settings.highlightUncertain = true;
  f.settingsChanged({ highlightUncertain: { newValue: true } }, 'local');
  await waitFor(() => f.badge(0).style.backgroundColor === '#fcd34d');
});

test('different rendered account IDs with the same handle keep their own location chips', async () => {
  let finishFormer;
  const pending = new Promise(resolve => { finishFormer = resolve; });
  const former = { id_str: '2', screen_name: 'Alice' };
  const current = { id_str: '3', screen_name: 'Alice' };
  const f = contentFixture({
    accounts: [
      { handle: 'Alice', name: 'Former' },
      { handle: 'Alice', name: 'Current' }
    ],
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: { viewer: { id_str: '1', screen_name: 'Viewer' }, former, current },
      renderedProfiles: [former, current],
      idLookup: id => id === '2' ? pending : { success: true, country: 'India' }
    }
  });
  await waitFor(() => f.badge(1)?.textContent === '🇮🇳 IND' && f.blocks.length === 1);
  finishFormer({ success: true, country: 'Canada' });
  await waitFor(() => f.badge(0)?.textContent === '🇨🇦 CAN');
  assert.equal(f.badge(1).textContent, '🇮🇳 IND');
  assert.deepEqual(f.blocks, ['3']);
});

test('auto-block uses the rendered account when X retains a former handle owner', async () => {
  const current = { id_str: '3', screen_name: 'Alice' };
  const f = contentFixture({
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' },
        current
      },
      renderedProfiles: { alice: current },
      idLookup: () => ({ success: true, country: 'India' })
    }
  });
  await waitFor(() => f.blocks.length === 1);
  assert.deepEqual(f.blocks, ['3']);
  assert.deepEqual(f.calls.filter(call => call.type === 'lookup-id').map(call => call.userId), ['3']);
});

test('auto-block rechecks the current React fiber if X recycles the name during lookup', async () => {
  let resolveLookup;
  const pending = new Promise(resolve => { resolveLookup = resolve; });
  const f = contentFixture({
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' },
        current: { id_str: '3', screen_name: 'Alice' }
      },
      idLookup: id => id === '2' ? pending : { success: true, country: 'India' }
    }
  });
  await waitFor(() => f.calls.some(call => call.type === 'lookup-id'));
  const fiber = f.links[0].wrappedJSObject['__reactFiber$test'];
  const currentRoot = { memoizedProps: fiber.return.memoizedProps };
  fiber.return.stateNode = { current: currentRoot };
  fiber.alternate = {
    memoizedProps: { userData: { userId: '3', screenName: 'Alice' } },
    return: currentRoot
  };
  resolveLookup({ success: true, country: 'India' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.blocks, []);
  f.listeners.get('scroll')();
  await waitFor(() => f.blocks.length === 1);
  assert.deepEqual(f.blocks, ['3']);
});

test('a renamed handle keeps its pending check for the same rendered X ID', async () => {
  let resolveLookup;
  const pending = new Promise(resolve => { resolveLookup = resolve; });
  const f = contentFixture({
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' }
      },
      idLookup: () => pending
    }
  });
  await waitFor(() => f.calls.some(call => call.type === 'lookup-id'));
  f.links[0].setAttribute('href', '/Alicia');
  f.handleLinks[0].setAttribute('href', '/Alicia');
  f.handleLinks[0].textContent = '@Alicia';
  f.links[0].wrappedJSObject['__reactFiber$test'].memoizedProps.userData.screenName = 'Alicia';
  resolveLookup({ success: true, country: 'India' });
  await waitFor(() => f.blocks.length === 1);
  assert.equal(f.calls.filter(call => call.type === 'lookup-id').length, 1);
  assert.equal(f.badge(0).dataset.xAccountHandle, 'alicia');
  assert.deepEqual(f.blocks, ['2']);
});

test('auto-block skips a write if another tab changed the session identity', async () => {
  let resolveLookup;
  const pending = new Promise(resolve => { resolveLookup = resolve; });
  const f = contentFixture({
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' }
      },
      idLookup: () => pending
    }
  });
  await waitFor(() => f.calls.some(call => call.type === 'lookup-id'));
  f.document.cookie = 'twid=u%3D3';
  resolveLookup({ success: true, country: 'India' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.blocks, []);
});

test('turning auto-block off preserves location chips already checked by ID', async () => {
  const settings = { autoBlockSouthAsia: true };
  const f = contentFixture({
    locations: { alice: 'Pakistan' },
    autoBlock: {
      settings,
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' }
      },
      idLookup: () => ({ success: true, country: 'India' })
    }
  });
  await waitFor(() => f.blocks.length === 1);
  const badge = f.badge(0);
  badge.style.fontFamily = 'serif';
  settings.autoBlockSouthAsia = false;
  f.settingsChanged({ autoBlockSouthAsia: { newValue: false } }, 'local');
  await waitFor(() => badge.style.fontFamily !== 'serif');
  assert.equal(badge.textContent, '🇮🇳 IND');
  assert.equal(f.calls.filter(call => call.type === 'lookup-id').length, 1);
});

test('turning auto-block off during an ID lookup prevents the pending write', async () => {
  let resolveLookup;
  const pending = new Promise(resolve => { resolveLookup = resolve; });
  const settings = { autoBlockSouthAsia: true };
  const f = contentFixture({
    locations: { alice: 'Southern Asia' },
    autoBlock: {
      settings,
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' }
      },
      idLookup: () => pending
    }
  });
  await waitFor(() => f.calls.some(call => call.type === 'lookup-id'));
  settings.autoBlockSouthAsia = false;
  f.settingsChanged({ autoBlockSouthAsia: { newValue: false } }, 'local');
  resolveLookup({ success: true, country: 'India', accurate: true, createdCountryAccurate: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.blocks, []);
});

test('a failed ID lookup retries before the handle entry expires', async () => {
  let now = Date.now();
  let retry;
  let calls = 0;
  const f = contentFixture({
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' }
      },
      clock: { now: () => now },
      setTimeout(callback, delay) {
        if (delay > 1000) {
          retry = { callback, delay };
          return null;
        }
        return setTimeout(callback, delay);
      },
      idLookup: () => {
        calls++;
        if (calls === 1) throw new Error('Message port disconnected');
        if (calls === 2) return { success: false };
        return { success: true, country: 'India' };
      }
    }
  });
  await waitFor(() => retry);
  assert.deepEqual(f.blocks, []);
  assert.ok(retry.delay < 30 * 60 * 1000);
  const firstRetry = retry;
  now += retry.delay;
  retry.callback();
  await waitFor(() => retry !== firstRetry);
  assert.deepEqual(f.blocks, []);
  now += retry.delay;
  retry.callback();
  await waitFor(() => f.blocks.length === 1);
  assert.equal(calls, 3);
  assert.deepEqual(f.blocks, ['2']);
});

test('a rejected native block retries using a fresh ID lookup', async () => {
  let now = Date.now();
  let retry;
  let writes = 0;
  let lookups = 0;
  const f = contentFixture({
    locations: { alice: 'India' },
    autoBlock: {
      settings: { autoBlockSouthAsia: true },
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' }
      },
      clock: { now: () => now },
      setTimeout(callback, delay) {
        if (delay > 1000) {
          retry = { callback, delay };
          return null;
        }
        return setTimeout(callback, delay);
      },
      idLookup: () => {
        lookups++;
        return { success: true, country: 'India' };
      },
      dispatch: () => {
        if (++writes === 1) throw new Error('X could not block the account');
      }
    }
  });
  await waitFor(() => retry);
  assert.deepEqual(f.blocks, []);
  assert.equal(lookups, 1);
  now += retry.delay;
  retry.callback();
  await waitFor(() => f.blocks.length === 1);
  assert.equal(lookups, 2);
  assert.equal(writes, 2);
});

test('excluding uncertain cases requires both accuracy fields from the immutable ID lookup', async () => {
  let certain = false;
  const settings = { autoBlockSouthAsia: true, autoBlockUncertain: false };
  const f = contentFixture({
    locations: { alice: 'India' },
    autoBlock: {
      settings,
      profiles: {
        viewer: { id_str: '1', screen_name: 'Viewer' },
        alice: { id_str: '2', screen_name: 'Alice' }
      },
      idLookup: () => ({ success: true, country: 'India', accurate: true,
        createdCountryAccurate: certain ? true : null })
    }
  });
  await waitFor(() => f.calls.some(call => call.type === 'lookup-id'));
  assert.deepEqual(f.blocks, []);
  certain = true;
  f.settingsChanged({ autoBlockUncertain: { newValue: false } }, 'local');
  await waitFor(() => f.blocks.length === 1);
  assert.deepEqual(f.blocks, ['2']);
});

test('all DOM-mounted accounts are prefetched before they enter the viewport', async () => {
  const f = contentFixture();
  await waitFor(() => f.badge(0)?.textContent === '🇯🇵 JPN' &&
    f.badge(1)?.textContent === '🇯🇵 JPN' &&
    f.badge(2)?.textContent === '🇯🇵 JPN');
  assert.deepEqual(f.calls.map(c => c.username).sort(), ['alice', 'bob', 'carol']);
});

test('legacy chips stay visible while their metadata refresh is pending', async () => {
  let finish;
  const refresh = new Promise(resolve => { finish = resolve; });
  const f = contentFixture({
    accounts: [{ handle: 'Alice', name: 'Alice' }],
    lookup: ({ refresh: shouldRefresh }) => shouldRefresh ? refresh : {
      success: true, country: 'Japan', accurate: true, refresh: true
    }
  });
  await waitFor(() => f.badge(0)?.textContent === '🇯🇵 JPN');
  assert.equal(f.badge(0).style.backgroundColor, '#f5f5f5');
  finish({
    success: true, country: 'Japan', accurate: true,
    createdCountryAccurate: true, source: 'United States App Store'
  });
  await waitFor(() => f.badge(0)?.textContent === '🇯🇵 JPN via USA');
  assert.equal(f.badge(0).style.backgroundColor, '#f5f5f5');
});

test('chip takes its intrinsic width immediately BEFORE display-name link', async () => {
  const f = contentFixture();
  await waitFor(() => f.badge(0)?.textContent === '🇯🇵 JPN');
  const [badge, name] = f.rows[0].children;
  assert.equal(name, f.links[0]);
  assert.equal(f.badge(0), badge);
  assert.equal(f.rows[0].attrs['data-x-account-flag-header'], 'true');
  assert.deepEqual(f.rows[0].style, {});
  assert.equal(badge.style.marginInlineStart, '0');
  assert.equal(badge.style.width, undefined);
  assert.equal(badge.style.minWidth, undefined);
  assert.equal(badge.style.maxWidth, undefined);
  assert.equal(badge.style.flex, '0 0 auto');
  assert.equal(badge.style.backgroundColor, '#f5f5f5');
  assert.equal(badge.style.paddingInline, '0.35rem');
  assert.equal(name.textContent, 'Alice');
});

test('chips show connection sources and reflect both accuracy fields with South Asia precedence', async () => {
  const cases = [
    [{ country: 'Japan', createdCountryAccurate: true, source: 'United States App Store' },
      '🇯🇵 JPN via USA', '#f5f5f5'],
    [{ country: 'Japan', accurate: true, createdCountryAccurate: true, source: 'Web' },
      '🇯🇵 JPN via Web', '#f5f5f5'],
    [{ country: 'Japan', accurate: false, createdCountryAccurate: true, source: 'Canada Android App' },
      '🇯🇵 JPN via CAN', '#f5f5f5'],
    [{ country: 'Japan', accurate: true, createdCountryAccurate: false, source: 'East Asia App Store' },
      '🇯🇵 JPN via E Asia', '#f5f5f5'],
    [{ country: 'Japan', accurate: true, createdCountryAccurate: true, source: 'Japan App Store' },
      '🇯🇵 JPN', '#f5f5f5'],
    [{ country: 'North America', accurate: true, createdCountryAccurate: true, source: 'North America App Store' },
      'N America', '#f5f5f5'],
    [{ country: 'East Asia', accurate: true, createdCountryAccurate: true, source: 'North America App Store' },
      'E Asia via N America', '#f5f5f5'],
    [{ country: 'Japan', accurate: true },
      '🇯🇵 JPN', '#f5f5f5'],
    [{ country: 'India', accurate: false, source: 'Web' },
      '🇮🇳 IND via Web', '#fca5a5'],
    [{ country: 'Japan', accurate: true, createdCountryAccurate: true, source: 'India Google Play Store' },
      '🇯🇵 JPN via IND', '#f5f5f5']
  ];
  const f = contentFixture({
    accounts: cases.map((_, i) => ({ handle: 'Source' + i, name: 'Source ' + i })),
    lookup: ({ username }) => ({ success: true, ...cases[Number(username.slice(6))][0] })
  });
  await waitFor(() => cases.every((_, i) => f.badge(i)));
  for (const [i, [, text, background]] of cases.entries()) {
    assert.equal(f.badge(i).textContent, text);
    assert.equal(f.badge(i).style.backgroundColor, background);
  }
  assert.match(f.badge(0).title, /connected via United States App Store/);
  assert.match(f.badge(0).title, /has not confirmed this location/);
  assert.match(f.badge(7).title, /has not confirmed the account creation country/);
});

test('header, quoted-post and bio chips assign and reapply the sans-serif font stack', async () => {
  const f = contentFixture({
    accounts: [
      { type: 'User-Name', handle: 'Alice', name: 'Alice' },
      { type: 'User-Name', quoted: true, handle: 'Carol', name: 'Carol' },
      { type: 'UserCell', handle: 'Bob', name: 'Bob', bio: ['Dave'] }
    ],
    locations: { alice: 'Japan', carol: 'East Asia', bob: 'Pakistan', dave: 'South Korea' }
  });
  await waitFor(() => f.badge(0) && f.badge(1) && f.badge(2) &&
    f.bioRows[2][0].link.previousElementSibling?.dataset?.xAccountFlag === 'true');

  const chips = [f.badge(0), f.badge(1), f.badge(2),
    f.bioRows[2][0].link.previousElementSibling];
  const expectedFont = 'TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  for (const chip of chips) {
    assert.equal(chip.style.fontFamily, expectedFont);
    chip.style.fontFamily = 'serif';
  }

  // Existing chips are restyled on rescans, not only when first created.
  f.listeners.get('scroll')();
  await waitFor(() => chips.every(chip => chip.style.fontFamily === expectedFont));
  assert.equal(f.bioRows[2][0].link.previousElementSibling, chips[3]);
});

test('broad geographical regions have square light-background chips', async () => {
  const f = contentFixture({ locations: { alice: 'East Asia', bob: 'Europe' } });
  await waitFor(() => f.badge(0)?.textContent === 'E Asia' &&
    f.badge(1)?.textContent === 'Europe');
  const badge = f.badge(0);
  assert.equal(badge.style.backgroundColor, '#f5f5f5');
  assert.equal(badge.style.color, '#171717');
  assert.equal(badge.style.paddingInline, '0.35rem');
  assert.equal(badge.style.borderRadius, '0');
  assert.equal(badge.style.boxSizing, 'border-box');
  assert.equal(badge.style.width, undefined);
  assert.equal(badge.style.textOverflow, undefined);
  assert.equal(badge.style.whiteSpace, 'nowrap');
  assert.equal(badge.title, 'Account based in East Asia (according to X)');
});

test('ISO alpha-3 chips resolve country names, aliases and alpha-2/3 codes', async () => {
  const cases = [
    ['Japan', '🇯🇵 JPN'], ['JP', '🇯🇵 JPN'], ['JPN', '🇯🇵 JPN'],
    ['United States of America', '🇺🇸 USA'], ['USA', '🇺🇸 USA'],
    ['UK', '🇬🇧 GBR'], ['United Kingdom', '🇬🇧 GBR'],
    ['South Korea', '🇰🇷 KOR'], ['Czech Republic', '🇨🇿 CZE'],
    ['Ivory Coast', '🇨🇮 CIV'], ['South Africa', '🇿🇦 ZAF'],
    ['Viet Nam', '🇻🇳 VNM'], ['Vietnam', '🇻🇳 VNM'],
    ['Bosnia and Herzegovina', '🇧🇦 BIH'],
    ['Bosnia & Herzegovina', '🇧🇦 BIH'],
    ['Hong Kong', '🇭🇰 HKG'], ['Palestine', '🇵🇸 PSE']
  ];
  const f = contentFixture({
    accounts: cases.map((_, i) => ({ handle: 'Country' + i, name: 'Country ' + i })),
    locations: Object.fromEntries(cases.map(([location], i) => ['country' + i, location]))
  });
  await waitFor(() => cases.every(([, label], i) => f.badge(i)?.textContent === label));
  assert.deepEqual(cases.map((_, i) => f.badge(i)?.textContent),
    cases.map(([, label]) => label));
  for (const [i, [location, label]] of cases.entries()) {
    const badge = f.badge(i);
    assert.equal(badge.textContent, label);
    assert.equal(badge.style.backgroundColor, '#f5f5f5');
    assert.equal(badge.style.paddingInline, '0.35rem');
    assert.equal(badge.title, 'Account based in ' + location + ' (according to X)');
  }
});

test('ISO English country names omitted by CLDR resolve to their ISO flags', async () => {
  // ISO 3166-1 English short names missing from Intl.DisplayNames(en).
  const cases = [
    ['Bonaire, Sint Eustatius and Saba', 'BQ', 'BES'],
    ['Bolivia, Plurinational State of', 'BO', 'BOL'],
    ['Brunei Darussalam', 'BN', 'BRN'],
    ['Congo, The Democratic Republic of the', 'CD', 'COD'],
    ['Congo', 'CG', 'COG'], ['Cabo Verde', 'CV', 'CPV'],
    ['Falkland Islands (Malvinas)', 'FK', 'FLK'],
    ['Micronesia, Federated States of', 'FM', 'FSM'],
    ['Heard Island and McDonald Islands', 'HM', 'HMD'],
    ['Iran, Islamic Republic of', 'IR', 'IRN'],
    ['Korea, Republic of', 'KR', 'KOR'],
    ["Lao People's Democratic Republic", 'LA', 'LAO'],
    ['Saint Martin (French part)', 'MF', 'MAF'],
    ['Moldova, Republic of', 'MD', 'MDA'], ['Myanmar', 'MM', 'MMR'],
    ['Pitcairn', 'PN', 'PCN'],
    ["Korea, Democratic People's Republic of", 'KP', 'PRK'],
    ['Palestine, State of', 'PS', 'PSE'],
    ['Russian Federation', 'RU', 'RUS'],
    ['South Georgia and the South Sandwich Islands', 'GS', 'SGS'],
    ['Saint Helena, Ascension and Tristan da Cunha', 'SH', 'SHN'],
    ['Sint Maarten (Dutch part)', 'SX', 'SXM'],
    ['Syrian Arab Republic', 'SY', 'SYR'],
    ['Taiwan, Province of China', 'TW', 'TWN'],
    ['Tanzania, United Republic of', 'TZ', 'TZA'],
    ['United States Minor Outlying Islands', 'UM', 'UMI'],
    ['Holy See (Vatican City State)', 'VA', 'VAT'],
    ['Saint Vincent and the Grenadines', 'VC', 'VCT'],
    ['Venezuela, Bolivarian Republic of', 'VE', 'VEN'],
    ['Virgin Islands, British', 'VG', 'VGB'],
    ['Virgin Islands, U.S.', 'VI', 'VIR'],
    // ISO/CLDR differences handled by typography normalization.
    ['Antigua and Barbuda', 'AG', 'ATG'],
    ['Bosnia and Herzegovina', 'BA', 'BIH'],
    ['Saint Barthélemy', 'BL', 'BLM'],
    ["Côte d'Ivoire", 'CI', 'CIV'],
    ['Hong Kong', 'HK', 'HKG'],
    ['Saint Kitts and Nevis', 'KN', 'KNA'],
    ['Saint Lucia', 'LC', 'LCA'],
    ['Macao', 'MO', 'MAC'],
    ['Saint Pierre and Miquelon', 'PM', 'SPM'],
    ['Svalbard and Jan Mayen', 'SJ', 'SJM'],
    ['Sao Tome and Principe', 'ST', 'STP'],
    ['Turks and Caicos Islands', 'TC', 'TCA'],
    ['Trinidad and Tobago', 'TT', 'TTO'],
    ['Wallis and Futuna', 'WF', 'WLF']
  ];
  const f = contentFixture({
    accounts: cases.map((_, i) => ({ handle: 'Iso' + i, name: 'ISO ' + i })),
    locations: Object.fromEntries(cases.map(([location], i) => ['iso' + i, location]))
  });
  await waitFor(() => cases.every((_, i) => !!f.badge(i)));
  for (const [i, [location, code, alpha3]] of cases.entries()) {
    const flag = String.fromCodePoint(...[...code].map(c => 127397 + c.charCodeAt(0)));
    assert.equal(f.badge(i).textContent, flag + ' ' + alpha3, location);
  }
});

test('X variants, diacritics, ampersands and whitespace resolve consistently', async () => {
  const cases = [
    ['Macedonia', '🇲🇰 MKD'], ['East Timor', '🇹🇱 TLS'],
    ['Bonaire', '🇧🇶 BES'], ['Swaziland', '🇸🇿 SWZ'],
    ['Burma', '🇲🇲 MMR'], ['Holy See', '🇻🇦 VAT'],
    ['Reunion', '🇷🇪 REU'], ['Réunion', '🇷🇪 REU'],
    ['Sao Tome and Principe', '🇸🇹 STP'],
    ["Côte d'Ivoire", '🇨🇮 CIV'], ['Côte d’Ivoire', '🇨🇮 CIV'],
    ["Cote d'Ivoire", '🇨🇮 CIV'],
    ['Antigua and Barbuda', '🇦🇬 ATG'],
    ['Bosnia and Herzegovina', '🇧🇦 BIH'],
    ['Bosnia & Herzegovina', '🇧🇦 BIH'],
    ['Saint Lucia', '🇱🇨 LCA'], ['St. Lucia', '🇱🇨 LCA'],
    ['Turkiye', '🇹🇷 TUR'], ['Türkiye', '🇹🇷 TUR'],
    ['Great Britain', '🇬🇧 GBR'],
    ['United Kingdom of Great Britain and Northern Ireland', '🇬🇧 GBR'],
    ['UAE', '🇦🇪 ARE'], ['  Viet   Nam  ', '🇻🇳 VNM'],
    ['Republic of Moldova', '🇲🇩 MDA'],
    ['Federated States of Micronesia', '🇫🇲 FSM']
  ];
  const f = contentFixture({
    accounts: cases.map((_, i) => ({ handle: 'Alias' + i, name: 'Alias ' + i })),
    locations: Object.fromEntries(cases.map(([location], i) => ['alias' + i, location]))
  });
  await waitFor(() => cases.every((_, i) => !!f.badge(i)));
  cases.forEach(([location, label], i) => assert.equal(f.badge(i).textContent, label, location));
});

test('peer-reported X labels and CLDR alternative territory names resolve', async () => {
  const cases = [
    ['Bosnia', '🇧🇦 BIH'], ['Britain', '🇬🇧 GBR'],
    ['Svalbard', '🇸🇯 SJM'], ['US Virgin Islands', '🇻🇮 VIR'],
    ['United States Virgin Islands', '🇻🇮 VIR'],
    ['Congo-Brazzaville', '🇨🇬 COG'], ['Congo-Kinshasa', '🇨🇩 COD'],
    ["Democratic People's Republic of Korea", '🇰🇵 PRK'],
    ['Micronesia (Federated States of)', '🇫🇲 FSM'],
    ['United Republic of Tanzania', '🇹🇿 TZA'],
    ['State of Palestine', '🇵🇸 PSE'],
    ['Svalbard and Jan Mayen Islands', '🇸🇯 SJM'],
    ['Wallis and Futuna Islands', '🇼🇫 WLF'], ['Naoero', '🇳🇷 NRU'],
    ['Bolivia (Plurinational State of)', '🇧🇴 BOL'],
    ['Iran (Islamic Republic of)', '🇮🇷 IRN'],
    ['Netherlands (Kingdom of the)', '🇳🇱 NLD'],
    ['Venezuela (Bolivarian Republic of)', '🇻🇪 VEN'],
    ['China, Hong Kong Special Administrative Region', '🇭🇰 HKG'],
    ['China, Macao Special Administrative Region', '🇲🇴 MAC'],
    ['Cocos Islands', '🇨🇨 CCK'], ['Congo (DRC)', '🇨🇩 COD'],
    ['Congo (Republic)', '🇨🇬 COG'],
    ['Falkland Islands (Islas Malvinas)', '🇫🇰 FLK'],
    ['Chagos Archipelago', '🇮🇴 IOT'],
    ['Aotearoa New Zealand', '🇳🇿 NZL']
  ];
  const f = contentFixture({
    accounts: cases.map((_, i) => ({ handle: 'Variant' + i, name: 'Variant ' + i })),
    locations: Object.fromEntries(cases.map(([name], i) => ['variant' + i, name]))
  });
  await waitFor(() => cases.every((_, i) => !!f.badge(i)));
  cases.forEach(([name, label], i) => assert.equal(f.badge(i).textContent, label, name));
});

test('unrecognized locations and broad regions do not acquire country flags', async () => {
  const cases = [
    ['Kosovo', 'Kosovo'], ['XK', 'XK'], ['Atlantis', 'Atlantis'],
    ['Europe', 'Europe'], ['European Union', 'European Union'],
    ['East Asia & Pacific', 'East Asia & Pacific'],
    ['Eastern Europe (Non-EU)', 'Eastern Europe (Non-EU)']
  ];
  const f = contentFixture({
    accounts: cases.map((_, i) => ({ handle: 'Unknown' + i, name: 'Unknown ' + i })),
    locations: Object.fromEntries(cases.map(([name], i) => ['unknown' + i, name]))
  });
  await waitFor(() => cases.every((_, i) => !!f.badge(i)));
  cases.forEach(([name, label], i) => assert.equal(f.badge(i).textContent, label, name));
});

test('CLDR region identifiers and variant names use curated abbreviations', async () => {
  const cases = [
    ['East Asia', 'E Asia'], ['Eastern Asia', 'E Asia'], ['030', 'E Asia'],
    ['Southeast Asia', 'SE Asia'], ['South-eastern Asia', 'SE Asia'],
    ['035', 'SE Asia'], ['Northern Europe', 'N Europe'],
    ['Latin America', 'LATAM'], ['419', 'LATAM'],
    ['Sub-Saharan Africa', 'SSA'], ['202', 'SSA'],
    ['Middle East', 'M East'], ['Central Europe', 'C Europe'],
    ['Europe', 'Europe'], ['EU', 'European Union'],
    ['Atlantis', 'Atlantis'], ['XK', 'XK']
  ];
  const f = contentFixture({
    accounts: cases.map((_, i) => ({ handle: 'Region' + i, name: 'Region ' + i })),
    locations: Object.fromEntries(cases.map(([location], i) => ['region' + i, location]))
  });
  await waitFor(() => cases.every(([, label], i) => f.badge(i)?.textContent === label));
  assert.deepEqual(cases.map((_, i) => f.badge(i)?.textContent),
    cases.map(([, label]) => label));
  for (const [i, [location, label]] of cases.entries()) {
    assert.equal(f.badge(i).textContent, label);
    assert.equal(f.badge(i).title, 'Account based in ' + location + ' (according to X)');
  }
});

test('UN M49 Southern Asia and all nine constituent countries use Tailwind red chips', async () => {
  const countries = [
    ['Afghanistan', 'AF', 'AFG'], ['Bangladesh', 'BD', 'BGD'],
    ['Bhutan', 'BT', 'BTN'], ['India', 'IN', 'IND'],
    ['Iran', 'IR', 'IRN'], ['Maldives', 'MV', 'MDV'],
    ['Nepal', 'NP', 'NPL'], ['Pakistan', 'PK', 'PAK'],
    ['Sri Lanka', 'LK', 'LKA']
  ];
  const cases = [
    ...['South Asia', 'Southern Asia', '034'].map(location => [location, 'S Asia', true]),
    ...countries.flatMap(([name, alpha2, alpha3]) => {
      const flag = String.fromCodePoint(...[...alpha2].map(c => 127397 + c.charCodeAt(0)));
      return [name, alpha2, alpha3].map(location =>
        [location, flag + ' ' + alpha3, true]);
    }),
    ['Iran, Islamic Republic of', '🇮🇷 IRN', true],
    ['Iran (Islamic Republic of)', '🇮🇷 IRN', true],
    ['China', '🇨🇳 CHN', false], ['Myanmar', '🇲🇲 MMR', false],
    ['British Indian Ocean Territory', '🇮🇴 IOT', false],
    ['Southeast Asia', 'SE Asia', false], ['Western Asia', 'W Asia', false],
    ['Asia', 'Asia', false]
  ];
  const f = contentFixture({
    accounts: cases.map((_, i) => ({ handle: 'Place' + i, name: 'Place ' + i })),
    locations: Object.fromEntries(cases.map(([location], i) => ['place' + i, location]))
  });
  await waitFor(() => cases.every((_, i) => !!f.badge(i)));
  for (const [i, [location, label, southAsia]] of cases.entries()) {
    const chip = f.badge(i);
    assert.equal(chip.textContent, label);
    assert.equal(chip.style.backgroundColor, southAsia ? '#fca5a5' : '#f5f5f5', location);
    assert.equal(chip.style.color, southAsia ? '#7f1d1d' : '#171717', location);
    assert.equal(chip.title, 'Account based in ' + location + ' (according to X)');
  }
  const chip = f.badge(0);
  assert.ok(contrastRatio(chip.style.color, chip.style.backgroundColor) >= 4.5,
    'South Asia chip text must meet WCAG AA normal-text contrast');
});

test('South Asian styling applies to inline bio mentions and quoted headers', async () => {
  const f = contentFixture({
    accounts: [
      { type: 'UserCell', handle: 'Alice', name: 'Alice', bio: ['Bob'] },
      { type: 'User-Name', quoted: true, handle: 'Carol', name: 'Carol' }
    ],
    locations: { alice: 'Pakistan', bob: 'South Asia', carol: 'Nepal' }
  });
  await waitFor(() => f.badge(0)?.textContent === '🇵🇰 PAK' &&
    f.badge(1)?.textContent === '🇳🇵 NPL' &&
    f.bioRows[0][0].link.previousElementSibling?.textContent === 'S Asia');
  const chips = [f.badge(0), f.badge(1), f.bioRows[0][0].link.previousElementSibling];
  for (const chip of chips) {
    assert.equal(chip.style.backgroundColor, '#fca5a5');
    assert.equal(chip.style.color, '#7f1d1d');
  }
});

test('no placeholder is inserted while account locations are loading', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const f = contentFixture({ lookup: () => pending });
  assert.equal(f.badge(0), undefined);
  assert.deepEqual(f.rows[0].children, [f.links[0]]);
  finish({ success: true, country: 'East Asia', accurate: true, createdCountryAccurate: true });
  await waitFor(() => f.badge(0)?.textContent === 'E Asia');
  assert.equal(f.rows[0].children[0], f.badge(0));
  assert.equal(f.badge(0).style.width, undefined);
  assert.equal(f.badge(0).style.backgroundColor, '#f5f5f5');
  assert.equal(f.rows[0].insertions, 1);
});

test('empty and failed lookups leave no blank slot', async () => {
  for (const result of [
    { success: true, country: null },
    { success: false }
  ]) {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const f = contentFixture({ lookup: () => pending });
    assert.equal(f.badge(0), undefined);
    finish(result);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(f.badge(0), undefined);
    assert.deepEqual(f.rows[0].children, [f.links[0]]);
  }
});

test('rescans reuse the existing chip rather than duplicating it', async () => {
  const f = contentFixture({ locations: { alice: 'East Asia' } });
  await waitFor(() => f.badge(0)?.textContent === 'E Asia');
  const slot = f.badge(0);
  f.listeners.get('scroll')();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(f.badge(0), slot);
  assert.equal(f.rows[0].children.length, 2);
  assert.equal(f.rows[0].insertions, 1);
});

test('UserCell puts account badge before display name and keeps bio mentions inline', async () => {
  const f = contentFixture({
    accounts: [{
      type: 'UserCell', handle: 'AyatsunoYuni', name: '유니 Yuni',
      bio: ['StelLive_kr', 'rainydayinabi', 'KA_XA_']
    }],
    locations: {
      ayatsunoyuni: 'Japan',
      stellive_kr: 'South Korea',
      rainydayinabi: 'Korea',
      ka_xa_: 'East Asia'
    }
  });
  await waitFor(() => f.badge(0)?.textContent === '🇯🇵 JPN' &&
    f.bioRows[0][2].link.previousElementSibling?.textContent === 'E Asia');
  assert.deepEqual(f.calls.map(call => call.username).sort(),
    ['ayatsunoyuni', 'stellive_kr', 'rainydayinabi', 'ka_xa_'].sort());
  assert.equal(f.rows[0].children[0], f.badge(0));
  assert.equal(f.rows[0].children[1], f.links[0]);
  assert.equal(f.links[0].textContent, '유니 Yuni');
  assert.equal(f.handleLinks[0].textContent, '@AyatsunoYuni');

  const mentions = f.bioRows[0];
  for (const mention of mentions) {
    assert.equal(mention.row.children.length, 1,
      'do not insert badge beside the inline mention wrapper');
    assert.equal(mention.row.insertions, 0);
    assert.equal(mention.row.children[0].children[1], mention.link);
    assert.equal(mention.row.children[0].children.length, 2);
    assert.equal(mention.row.children[0].children[0].dataset.xAccountFlag, 'true');
  }
  const label = mentions[2].link.previousElementSibling;
  assert.equal(label.style.backgroundColor, '#f5f5f5');
  assert.equal(label.style.color, '#171717');
  assert.equal(label.style.paddingInline, '0.35rem');
  assert.equal(label.style.borderRadius, '0');
  assert.equal(label.style.marginInlineStart, '0.25rem');
  assert.equal(mentions[2].row.style.flexDirection, undefined,
    'do not override inline bio layout');
});

test('UserCell bio location remains inline before @mention across rescans', async () => {
  const f = contentFixture({
    accounts: [{ type: 'UserCell', handle: 'DrLoupis',
      name: 'Dr. Anastasia Maria Loupis', bio: ['DrLoupis__'] }],
    locations: { drloupis: 'United States', drloupis__: 'United States' }
  });
  await waitFor(() => f.badge(0)?.textContent === '🇺🇸 USA' &&
    f.bioRows[0][0].link.previousElementSibling?.textContent === '🇺🇸 USA');
  const mention = f.bioRows[0][0];
  const chip = mention.link.previousElementSibling;
  assert.equal(mention.row.children.length, 1);
  assert.equal(mention.row.children[0].children[0], chip);
  assert.equal(mention.row.children[0].children[1], mention.link);
  assert.equal(chip.style.marginInlineEnd, '0.35rem');
  assert.equal(chip.style.marginInlineStart, '0.25rem');
  assert.equal(mention.row.insertions, 0);
  f.listeners.get('scroll')();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(mention.link.previousElementSibling, chip);
  assert.equal(mention.row.children.length, 1);
  assert.equal(mention.row.children[0].children.length, 2);
  assert.equal(mention.row.children[0].insertions, 1);
  assert.equal(mention.row.insertions, 0);

  // A chip inserted by an older version after the link must be moved, not duplicated.
  const wrapper = mention.row.children[0];
  wrapper.insertBefore(chip, null);
  chip.style.marginInlineStart = '0.35rem';
  chip.style.marginInlineEnd = '0';
  f.listeners.get('scroll')();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(wrapper.children.length, 2);
  assert.equal(wrapper.children[0], chip);
  assert.equal(wrapper.children[1], mention.link);
  assert.equal(chip.style.marginInlineStart, '0.25rem');
  assert.equal(chip.style.marginInlineEnd, '0.35rem');
});

test('profile description mentions render inline without annotating unrelated links', async () => {
  const f = contentFixture({
    accounts: [{ type: 'UserName', handle: 'thdxr', name: 'dax' }],
    profileDescription: [
      { href: '/opencode', text: '@opencode' },
      { href: '/anomalyco', text: '@anomalyco' },
      { href: 'https://t.co/bWom5srB32', text: 'thdxr.com' },
      { href: '/another', text: '@notanother' }
    ],
    locations: { thdxr: 'United States', opencode: 'Japan', anomalyco: 'Pakistan' }
  });
  await waitFor(() => f.badge(0)?.textContent === '🇺🇸 USA' &&
    f.profileBio[0].link.firstElementChild?.textContent === '🇯🇵 JPN' &&
    f.profileBio[1].link.firstElementChild?.textContent === '🇵🇰 PAK');
  assert.deepEqual(f.calls.map(call => call.username).sort(),
    ['thdxr', 'opencode', 'anomalyco'].sort());
  for (const { link, wrapper } of f.profileBio.slice(0, 2)) {
    assert.equal(wrapper.children.length, 1);
    assert.equal(wrapper.children[0], link);
    assert.equal(link.firstElementChild.dataset.xAccountFlag, 'true');
    assert.equal(link.firstElementChild.style.marginInlineStart, '0.25rem');
    assert.equal(link.style.display, undefined);
    assert.equal(link.firstElementChild.style.flex, '0 1 auto');
    assert.equal(wrapper.style.display, undefined);
  }
  assert.equal(f.profileBio[2].link.children?.length || 0, 0);
  assert.equal(f.profileBio[3].link.children?.length || 0, 0);
  const chips = f.profileBio.slice(0, 2).map(({ link }) => link.firstElementChild);
  f.listeners.get('scroll')();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(f.profileBio.slice(0, 2).map(({ link }) => link.firstElementChild), chips);
  assert.equal(f.profileBio[0].link.children.length, 1);
  assert.equal(f.profileBio[1].link.children.length, 1);
});

test('quoted-post header with plain-text name and tabindex handle renders location', async () => {
  const f = contentFixture({
    accounts: [{ type: 'User-Name', quoted: true,
      handle: 'PeterJ_Walker', name: 'Peter Walker' }],
    locations: { peterj_walker: 'United States' }
  });
  await waitFor(() => f.badge(0)?.textContent === '🇺🇸 USA');
  assert.deepEqual(f.calls.map(call => call.username), ['peterj_walker']);
  assert.equal(f.rows[0].children[0], f.badge(0));
  assert.equal(f.rows[0].children[1], f.links[0]);
  assert.equal(f.rows[0].attrs['data-x-account-flag-header'], 'true');
  assert.equal(f.badge(0).style.flex, '0 0 auto');
  assert.equal(f.badge(0).style.width, undefined);
  f.listeners.get('scroll')();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(f.rows[0].children.length, 2);
  assert.equal(f.rows[0].insertions, 1);
  assert.equal(f.calls.length, 1);
});

test('UserCell account, mentions and quoted header remain distinct', async () => {
  const f = contentFixture({
    accounts: [
      { type: 'UserCell', handle: 'PeterJ_Walker', name: 'Peter Walker',
        bio: ['OpenRouter', 'cartainc'] },
      { type: 'User-Name', quoted: true, handle: 'PeterJ_Walker',
        name: 'Peter Walker' }
    ],
    locations: { peterj_walker: 'United States', openrouter: 'United States',
      cartainc: 'United States' }
  });
  await waitFor(() => f.badge(0)?.textContent === '🇺🇸 USA' &&
    f.badge(1)?.textContent === '🇺🇸 USA' &&
    f.bioRows[0].every(mention => mention.link.previousElementSibling?.textContent === '🇺🇸 USA'));
  assert.deepEqual(f.calls.map(call => call.username).sort(),
    ['peterj_walker', 'openrouter', 'cartainc'].sort());
  assert.equal(f.rows[0].children.length, 2);
  assert.equal(f.rows[1].children.length, 2);
});

test('visible accounts are fetched before offscreen accounts in DOM order', async () => {
  const f = contentFixture({
    accounts: [
      { type: 'User-Name', handle: 'FarAway', name: 'Far Away', offscreen: true },
      { type: 'User-Name', handle: 'CloseBy', name: 'Close By' }
    ]
  });
  await waitFor(() => f.calls.length === 2);
  assert.deepEqual(f.calls.map(call => call.username), ['closeby', 'faraway']);
});

test('a newly visible account can overtake a full offscreen prefetch queue', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const accounts = Array.from({ length: 160 }, (_, index) => ({
    type: 'User-Name', handle: 'Person' + index,
    name: 'Person ' + index, offscreen: true
  }));
  const f = contentFixture({ accounts, lookup: () => pending });
  assert.equal(f.calls.length, 4);
  accounts[159].offscreen = false;
  f.listeners.get('scroll')();
  await new Promise(resolve => setTimeout(resolve, 120));
  finish({ success: true, country: 'Japan' });
  await waitFor(() => f.calls.length >= 5);
  assert.equal(f.calls[4].username, 'person159');
});


test('bio-only containers without account identity are not looked up', async () => {
  const f = contentFixture({
    accounts: [{ type: 'UserCell', handle: 'NoName', name: '',
      bio: ['OtherAccount'] }]
  });
  await waitFor(() => f.bioRows[0][0].link.previousElementSibling?.textContent === '🇯🇵 JPN');
  assert.deepEqual(f.calls.map(call => call.username), ['otheraccount']);
  assert.equal(f.rows[0].children.length, 1, 'no account identity badge');
});

// Relay fixture mirrors X's React/Relay web app: linked name/handle rows with
// no data-testid containers, a Relay environment, ViewerProvider and Router.
function relayFixture(options = {}) {
  const calls = [], fetchCalls = [], listeners = new Map();
  const accounts = options.accounts || [
    { handle: 'Alice', name: 'Alice', userId: '2' }
  ];
  const locations = options.locations || {};
  const records = new Map();

  function proxyRecord(id) {
    const data = records.get(id);
    if (!data) return undefined;
    return {
      getType: () => data.__typename,
      getValue: key => data[key],
      setValue: (value, key) => { data[key] = value; },
      getLinkedRecord: key => {
        const ref = data[key]?.__ref;
        return ref ? proxyRecord(ref) : undefined;
      },
      setLinkedRecord: (record, key) => {
        data[key] = { __ref: record.__id };
      },
      setLinkedRecords: (list, key) => {
        data[key] = { __refs: Array.from(list, record => record.__id) };
      },
      __id: id
    };
  }

  const relayEnv = {
    getStore: () => ({
      getSource: () => ({
        get: id => records.get(id),
        getRecordIDs: () => [...records.keys()]
      })
    }),
    commitUpdate(updater) {
      updater({
        get: id => proxyRecord(id),
        create: (id, typename) => {
          records.set(id, { __id: id, __typename: typename });
          return proxyRecord(id);
        }
      });
    }
  };

  const viewerContext = options.viewerContext === undefined
    ? { viewerId: '1', isLoggedIn: true, viewer: { userId: '1', screenName: 'Viewer' } }
    : options.viewerContext;
  const routerContext = {
    relayEnvironment: relayEnv,
    isAuthenticated: options.isAuthenticated ?? true,
    viewerId: options.routerViewerId === undefined ? '1' : options.routerViewerId,
    ...(options.delegationId ? { accountContext: { delegation: { accountId: options.delegationId } } } : {})
  };
  const routerFiber = { memoizedProps: { router: { options: { context: routerContext } } } };
  const envFiber = { memoizedProps: { environment: relayEnv }, return: routerFiber };
  const viewerFiber = viewerContext
    ? { memoizedProps: { value: viewerContext }, return: envFiber } : envFiber;

  function element(attrs = {}) {
    return {
      closest() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      ...attrs,
      dataset: attrs.dataset || {}, style: attrs.style || {},
      parentElement: null,
      get firstChild() { return this.children?.[0] || null; },
      get firstElementChild() { return this.children?.[0] || null; },
      get nextElementSibling() {
        const children = this.parentElement?.children || [];
        return children[children.indexOf(this) + 1] || null;
      },
      remove() {
        const children = this.parentElement?.children || [];
        const index = children.indexOf(this);
        if (index >= 0) children.splice(index, 1);
        this.parentElement = null;
      },
      insertBefore(child, anchor) {
        if (child.parentElement) child.remove();
        const children = this.children ||= [];
        const index = anchor ? children.indexOf(anchor) : children.length;
        children.splice(index < 0 ? children.length : index, 0, child);
        child.parentElement = this;
      },
      getAttribute(key) { return this.attrs?.[key] ?? null; },
      setAttribute(key, value) { (this.attrs ||= {})[key] = value; },
      removeAttribute(key) { if (this.attrs) delete this.attrs[key]; }
    };
  }

  const allLinks = [], nameLinks = [], rows = [];
  for (const acct of accounts) {
    const recordId = acct.recordId || ('User:' + acct.userId);
    const coreId = 'client:' + recordId + ':core';
    records.set(coreId, { __id: coreId, screen_name: acct.recordScreenName ?? acct.handle });
    const rec = {
      __id: recordId,
      __typename: 'User',
      rest_id: acct.userId,
      core: { __ref: coreId },
      is_following: acct.following === true,
      is_followed_by: acct.followedBy === true
    };
    if (acct.blocking !== undefined || acct.following !== undefined || acct.followedBy !== undefined) {
      const relId = 'client:' + recordId + ':relationship_perspectives';
      records.set(relId, {
        __id: relId,
        blocking: acct.blocking === true,
        following: acct.following === true,
        followed_by: acct.followedBy === true
      });
      rec.relationship_perspectives = { __ref: relId };
    }
    if (acct.followersCount !== undefined || acct.followingCount !== undefined) {
      const countsId = 'client:' + recordId + ':relationship_counts';
      records.set(countsId, {
        __id: countsId,
        followers: acct.followersCount ?? 0,
        following: acct.followingCount ?? 0
      });
      rec.relationship_counts = { __ref: countsId };
    }
    records.set(recordId, rec);

    const bounds = acct.offscreen
      ? { top: 1500, bottom: 1520, left: 0, right: 80 }
      : { top: 40, bottom: 60, left: 0, right: 80 };
    const nameLink = element({
      attrs: { href: '/' + acct.handle },
      textContent: acct.name,
      getBoundingClientRect: () => bounds,
      checkVisibility: ({ opacityProperty }) => !opacityProperty || !acct.transparent
    });
    const handleLink = element({
      attrs: { href: '/' + acct.handle, tabindex: '-1' },
      textContent: '@' + acct.handle
    });
    const nameWrap = element({ children: [nameLink] });
    const handleWrap = element({ children: [handleLink] });
    const pairRow = element({
      children: [nameWrap, handleWrap],
      querySelectorAll: selector => selector === 'a[href]' ? [nameLink, handleLink] : []
    });
    nameLink.parentElement = nameWrap;
    handleLink.parentElement = handleWrap;
    nameWrap.parentElement = pairRow;
    handleWrap.parentElement = pairRow;

    const baseParent = acct.outerUser
      ? { memoizedProps: { user: acct.outerUser }, return: viewerFiber } : viewerFiber;
    const fiber = {
      memoizedProps: { user: { rest_id: acct.userId, __id: recordId } },
      return: baseParent
    };
    nameLink.wrappedJSObject = acct.deferHydration ? {} : { '__reactFiber$relay': fiber };
    nameLink._attachHydratedFiber = () => {
      nameLink.wrappedJSObject['__reactFiber$relay'] = fiber;
    };
    allLinks.push(nameLink, handleLink);
    nameLinks.push(nameLink);
    rows.push(nameWrap);
  }

  for (const [id, data] of Object.entries(options.extraRecords || {})) {
    records.set(id, { __id: id, ...data });
  }

  const document = {
    documentElement: {
      clientHeight: 800, clientWidth: 900,
      getAttribute: name => name === 'lang' ? 'en' : null
    },
    visibilityState: 'visible',
    cookie: options.cookie === undefined ? 'twid=u%3D1; ct0=csrf-token-123' : options.cookie,
    querySelectorAll: selector => selector === 'a[href]' ? allLinks : [],
    addEventListener(name, fn) { listeners.set(name, fn); },
    createElement: () => element({ textContent: '' })
  };
  const window = {
    innerHeight: 800, innerWidth: 900,
    wrappedJSObject: {},
    addEventListener(name, fn) { listeners.set(name, fn); }
  };
  const browser = {
    storage: {
      local: { async get(defaults) { return { ...defaults, ...options.settings }; } },
      onChanged: { addListener() {} }
    },
    runtime: {
      async sendMessage(message) {
        calls.push(message);
        if (message.type === 'lookup-id') return options.idLookup(message.userId);
        return {
          success: true,
          country: Object.hasOwn(locations, message.username) ? locations[message.username] : 'Japan',
          accurate: true, createdCountryAccurate: true
        };
      }
    }
  };
  const fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    if (options.fetchImpl) return options.fetchImpl(url, init);
    const id = new URLSearchParams(init.body).get('user_id');
    return response(200, { id_str: id });
  };
  load('content.js', {
    document, window, browser, fetch, Headers, AbortController,
    Date: options.clock || Date, Intl, URL, URLSearchParams,
    cloneInto: value => value,
    exportFunction: fn => fn,
    setTimeout: options.setTimeout || setTimeout, clearTimeout,
    location: { origin: 'https://x.com', hostname: 'x.com', href: 'https://x.com/home', pathname: '/home' },
    MutationObserver: class { observe() {} }
  });
  const badge = index => rows[index].children.find(node => node.dataset?.xAccountFlag);
  return { calls, fetchCalls, listeners, nameLinks, rows, badge, records, document, viewerContext };
}

test('Relay web app auto-block calls blocks/create.json and updates the Relay store', async () => {
  const f = relayFixture({
    accounts: [
      { handle: 'Viewer', name: 'Viewer', userId: '1' },
      { handle: 'Target', name: 'Target', userId: '2', following: true, followedBy: true,
        followersCount: 10, followingCount: 5 },
      { handle: 'AlreadyBlocked', name: 'AlreadyBlocked', userId: '3', blocking: true },
      { handle: 'Offscreen', name: 'Offscreen', userId: '4', offscreen: true },
      { handle: 'JapanUser', name: 'JapanUser', userId: '5' }
    ],
    locations: {
      viewer: 'India', target: 'India', alreadyblocked: 'India',
      offscreen: 'India', japanuser: 'Japan'
    },
    settings: { autoBlockSouthAsia: true },
    idLookup: id => ({ success: true, country: id === '2' ? 'India' : 'Japan' })
  });
  await waitFor(() => f.fetchCalls.length === 1);
  assert.equal(f.fetchCalls[0].url, 'https://api.x.com/1.1/blocks/create.json');
  assert.equal(f.fetchCalls[0].init.method, 'POST');
  assert.equal(f.fetchCalls[0].init.credentials, 'include');
  assert.equal(f.fetchCalls[0].init.body, 'user_id=2');
  assert.equal(f.fetchCalls[0].init.headers['x-csrf-token'], 'csrf-token-123');
  assert.equal(f.fetchCalls[0].init.headers['x-twitter-auth-type'], 'OAuth2Session');
  assert.equal(f.fetchCalls[0].init.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.match(f.fetchCalls[0].init.headers.authorization, /^Bearer /);
  const rel = f.records.get('client:User:2:relationship_perspectives');
  const counts = f.records.get('client:User:2:relationship_counts');
  const user = f.records.get('User:2');
  assert.equal(rel.blocking, true);
  assert.equal(rel.following, false);
  assert.equal(rel.followed_by, false);
  assert.equal(user.is_following, false);
  assert.equal(user.is_followed_by, false);
  assert.equal(counts.followers, 9);
  assert.equal(counts.following, 4);
  assert.deepEqual(f.calls.filter(c => c.type === 'lookup-id').map(c => c.userId), ['2']);
});

test('Relay web app creates relationship_perspectives record when absent and supports name rules', async () => {
  const f = relayFixture({
    accounts: [{ handle: 'FlagUser', name: 'Hello 🏳️‍⚧️', userId: '20' }],
    locations: { flaguser: 'Japan' },
    settings: { autoBlockNameSymbols: true },
    idLookup: () => { throw new Error('name-only blocking must not fetch location IDs'); }
  });
  await waitFor(() => f.fetchCalls.length === 1);
  assert.equal(f.fetchCalls[0].init.body, 'user_id=20');
  const user = f.records.get('User:20');
  const rel = f.records.get(user.relationship_perspectives.__ref);
  assert.equal(rel.blocking, true);
  assert.equal(f.calls.some(c => c.type === 'lookup-id'), false);
});

test('Relay web app retries after SSR hydration and skips mismatched inner fibers', async () => {
  const f = relayFixture({
    accounts: [
      { handle: 'Hydrating', name: 'Hydrating', userId: '30', deferHydration: true },
      { handle: 'Mismatched', name: 'Mismatched', userId: '31', recordScreenName: 'SomeoneElse',
        outerUser: { rest_id: '32', __id: 'User:32', core: { screen_name: 'Mismatched' } } }
    ],
    locations: { hydrating: 'India', mismatched: 'India' },
    settings: { autoBlockSouthAsia: true },
    idLookup: () => ({ success: true, country: 'India' })
  });
  await waitFor(() => f.badge(0) && f.badge(1));
  assert.equal(f.fetchCalls.length, 0);
  f.nameLinks[0]._attachHydratedFiber();
  await waitFor(() => f.fetchCalls.length === 1);
  assert.equal(f.fetchCalls[0].init.body, 'user_id=30');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(f.fetchCalls.length, 1, 'must not fall back to outer user fiber');
});

test('Relay web app respects session guards, delegation headers and 429 backoff', async () => {
  let now = Date.now();
  let backoffTimer;
  let attempts = 0;
  const f = relayFixture({
    accounts: [
      { handle: 'DelegatedSelf', name: 'DelegatedSelf', userId: '99' },
      { handle: 'Target', name: 'Target', userId: '40' }
    ],
    locations: { delegatedself: 'India', target: 'India' },
    settings: { autoBlockSouthAsia: true },
    delegationId: '99',
    clock: { now: () => now },
    setTimeout(callback, delay) {
      if (delay >= 1000 && delay !== 10000) {
        backoffTimer = { callback, delay };
        return 1;
      }
      return setTimeout(callback, delay);
    },
    idLookup: () => ({ success: true, country: 'India' }),
    fetchImpl: async (url, init) => {
      attempts++;
      if (attempts === 1) return response(429, {}, { 'retry-after': '45' });
      const id = new URLSearchParams(init.body).get('user_id');
      return response(200, { id_str: id });
    }
  });
  await waitFor(() => backoffTimer);
  assert.equal(f.fetchCalls.length, 1);
  assert.equal(f.fetchCalls[0].init.body, 'user_id=40');
  assert.equal(f.fetchCalls[0].init.headers['x-act-as-user-id'], '99');
  assert.equal(f.fetchCalls[0].init.headers['x-contributor-version'], '1');
  assert.ok(backoffTimer.delay >= 44000);
  now += backoffTimer.delay;
  backoffTimer.callback();
  await waitFor(() => f.fetchCalls.length === 2);
  assert.equal(f.records.get('client:User:40:relationship_perspectives')?.blocking, true);
});

test('Relay web app aborts block when ct0 is absent or viewer logs out', async () => {
  let resolveLookup;
  const pending = new Promise(resolve => { resolveLookup = resolve; });
  const f = relayFixture({
    accounts: [{ handle: 'Alice', name: 'Alice', userId: '50' }],
    locations: { alice: 'India' },
    settings: { autoBlockSouthAsia: true },
    cookie: 'twid=u%3D1',
    idLookup: () => pending
  });
  await waitFor(() => f.badge(0));
  assert.equal(f.calls.some(c => c.type === 'lookup-id'), false, 'missing ct0 skips lookup');

  f.document.cookie = 'twid=u%3D1; ct0=csrf-ok';
  f.listeners.get('scroll')();
  await waitFor(() => f.calls.some(c => c.type === 'lookup-id'));
  f.viewerContext.isLoggedIn = false;
  resolveLookup({ success: true, country: 'India' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.fetchCalls.length, 0);
});

test('Relay web app covers quoted posts by a newly blocked author without disturbing other quotes', async () => {
  const f = relayFixture({
    accounts: [
      { handle: 'Target', name: 'Target', userId: '2' },
      { handle: 'Other', name: 'Other', userId: '3' }
    ],
    locations: { target: 'South Asia', other: 'United States' },
    settings: { autoBlockSouthAsia: true },
    idLookup: () => ({ success: true, country: 'South Asia', accurate: true, createdCountryAccurate: true }),
    extraRecords: {
      // Plain quoted tweet by Target -> should be wrapped in TweetWithVisibilityResults + interstitial.
      'Tweet:100': { __typename: 'Tweet', quoted_tweet_results: { __ref: 'TweetResults:200' } },
      'TweetResults:200': { __typename: 'TweetResults', result: { __ref: 'Tweet:200' } },
      'Tweet:200': { __typename: 'Tweet', core: { __ref: 'Tweet:200:core' } },
      'Tweet:200:core': { __typename: 'TweetCore', user_results: { __ref: 'Tweet:200:ur' } },
      'Tweet:200:ur': { __typename: 'UserResults', result: { __ref: 'User:2' } },
      // Quoted tweet already wrapped in TweetWithVisibilityResults without interstitial -> attach interstitial, keep existing fields.
      'Tweet:101': { __typename: 'Tweet', quoted_tweet_results: { __ref: 'TweetResults:201' } },
      'TweetResults:201': { __typename: 'TweetResults', result: { __ref: 'Vis:201' } },
      'Vis:201': { __typename: 'TweetWithVisibilityResults', tweet: { __ref: 'Tweet:201' }, limited_action_results: { __ref: 'Limited:201' } },
      'Tweet:201': { __typename: 'Tweet', core: { __ref: 'Tweet:201:core' } },
      'Tweet:201:core': { __typename: 'TweetCore', user_results: { __ref: 'Tweet:201:ur' } },
      'Tweet:201:ur': { __typename: 'UserResults', result: { __ref: 'User:2' } },
      // Quoted tweet that already has an interstitial -> leave untouched.
      'Tweet:102': { __typename: 'Tweet', quoted_tweet_results: { __ref: 'TweetResults:202' } },
      'TweetResults:202': { __typename: 'TweetResults', result: { __ref: 'Vis:202' } },
      'Vis:202': { __typename: 'TweetWithVisibilityResults', tweet: { __ref: 'Tweet:202' }, tweet_interstitial: { __ref: 'ExistingInt:202' } },
      'ExistingInt:202': { __typename: 'ContextualTweetInterstitial', is_revealed: true },
      'Tweet:202': { __typename: 'Tweet', core: { __ref: 'Tweet:202:core' } },
      'Tweet:202:core': { __typename: 'TweetCore', user_results: { __ref: 'Tweet:202:ur' } },
      'Tweet:202:ur': { __typename: 'UserResults', result: { __ref: 'User:2' } },
      // Quoted tweet by Other -> leave untouched.
      'Tweet:103': { __typename: 'Tweet', quoted_tweet_results: { __ref: 'TweetResults:203' } },
      'TweetResults:203': { __typename: 'TweetResults', result: { __ref: 'Tweet:203' } },
      'Tweet:203': { __typename: 'Tweet', core: { __ref: 'Tweet:203:core' } },
      'Tweet:203:core': { __typename: 'TweetCore', user_results: { __ref: 'Tweet:203:ur' } },
      'Tweet:203:ur': { __typename: 'UserResults', result: { __ref: 'User:3' } },
      // Standalone non-quoted TweetResults by Target -> leave untouched for blockedAuthorGate.
      'TweetResults:204': { __typename: 'TweetResults', result: { __ref: 'Tweet:204' } },
      'Tweet:204': { __typename: 'Tweet', core: { __ref: 'Tweet:204:core' } },
      'Tweet:204:core': { __typename: 'TweetCore', user_results: { __ref: 'Tweet:204:ur' } },
      'Tweet:204:ur': { __typename: 'UserResults', result: { __ref: 'User:2' } }
    }
  });
  await waitFor(() => f.fetchCalls.length === 1);

  const wrappedResult = f.records.get(f.records.get('TweetResults:200').result.__ref);
  assert.equal(wrappedResult.__typename, 'TweetWithVisibilityResults');
  assert.equal(wrappedResult.tweet.__ref, 'Tweet:200');
  const wrappedInt = f.records.get(wrappedResult.tweet_interstitial.__ref);
  assert.equal(wrappedInt.__typename, 'ContextualTweetInterstitial');
  assert.equal(wrappedInt.display_type, null);
  assert.equal(wrappedInt.is_revealed, false);
  const wrappedText = f.records.get(wrappedInt.text.__ref);
  assert.equal(wrappedText.text, 'This post is from an account you blocked.');
  assert.deepEqual(wrappedText.entities, { __refs: [] });

  const updatedVis = f.records.get('Vis:201');
  assert.equal(updatedVis.limited_action_results.__ref, 'Limited:201');
  assert.equal(f.records.get(updatedVis.tweet_interstitial.__ref).is_revealed, false);

  assert.equal(f.records.get('Vis:202').tweet_interstitial.__ref, 'ExistingInt:202');
  assert.equal(f.records.get('ExistingInt:202').is_revealed, true);
  assert.equal(f.records.get('TweetResults:203').result.__ref, 'Tweet:203');
  assert.equal(f.records.get('TweetResults:204').result.__ref, 'Tweet:204');
});
