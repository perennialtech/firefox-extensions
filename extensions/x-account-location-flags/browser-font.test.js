// Real Firefox/Gecko regression coverage for computed typography.
// Run after `npm ci` and `npx playwright install firefox`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { firefox } = require('playwright');

test('Firefox computes sans-serif fonts for all chip placements under serif parents',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <!doctype html>
      <style>
        body, .serif-parent { font-family: Georgia, serif; }
        .display-name { font-family: Arial, sans-serif; }
      </style>
      <section data-testid="User-Name">
        <div id="regular" class="serif-parent">
          <a class="display-name" href="/Alice" role="link">Alice</a>
          <a href="/Alice" role="link" tabindex="-1">@Alice</a>
        </div>
      </section>
      <section data-testid="User-Name">
        <div id="quoted" class="serif-parent">
          <div class="display-name" dir="ltr">Carol</div>
          <div tabindex="-1">@Carol</div>
        </div>
      </section>
      <section data-testid="UserCell">
        <div id="user-cell" class="serif-parent">
          <a class="display-name" href="/Bob" role="link">Bob</a>
          <a href="/Bob" role="link" tabindex="-1">@Bob</a>
        </div>
        <div dir="auto"><span id="bio" class="serif-parent">
          <a href="/Dave" role="link">@Dave</a>
        </span></div>
      </section>
    `);
    // Execute the shipped content script against a real DOM, without an X login
    // or remote API calls. Only the extension's messaging boundary is mocked.
    await page.evaluate(() => {
      const locations = { alice: 'Japan', carol: 'East Asia', bob: 'Pakistan', dave: 'South Korea' };
      window.browser = { runtime: { sendMessage: async ({ username }) => ({
        success: true, country: locations[username], accurate: username !== 'alice',
        createdCountryAccurate: true, source: username === 'alice' ? 'United States App Store' : null
      }) } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });

    const selectors = ['#regular', '#quoted', '#user-cell', '#bio'];
    await page.waitForFunction(selectors => selectors.every(selector =>
      document.querySelector(`${selector} > [data-x-account-flag="true"]`)), selectors);

    const regularChip = page.locator('#regular > [data-x-account-flag]');
    assert.equal(await regularChip.textContent(), '🇯🇵 JPN via USA');
    assert.equal(await regularChip.evaluate(chip => getComputedStyle(chip).backgroundColor),
      'rgb(245, 245, 245)');

    async function fontSnapshot() {
      return page.evaluate(selectors => selectors.map(selector => {
        const row = document.querySelector(selector);
        const chip = row.querySelector(':scope > [data-x-account-flag="true"]');
        return {
          parent: getComputedStyle(row).fontFamily,
          chip: getComputedStyle(chip).fontFamily
        };
      }), selectors);
    }

    function assertSansSerif(snapshot) {
      for (const { parent, chip } of snapshot) {
        assert.match(parent, /serif$/);
        assert.notEqual(chip, parent, 'chip must override its serif parent');
        assert.equal(chip.split(',').at(-1).trim(), 'sans-serif');
      }
    }

    assertSansSerif(await fontSnapshot());
    // Drain the scan scheduled by the initial DOM insertions, so the rescan
    // below is specifically triggered by our scroll event.
    await page.waitForTimeout(150);

    // Existing chips must be repaired on rescans as well as on first paint.
    await page.evaluate(selectors => {
      window.originalChips = selectors.map(selector =>
        document.querySelector(`${selector} > [data-x-account-flag="true"]`));
      window.originalChips.forEach(chip => { chip.style.fontFamily = 'serif'; });
    }, selectors);
    assert.deepEqual((await fontSnapshot()).map(({ chip }) => chip),
      Array(selectors.length).fill('serif'));
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.waitForFunction(selectors => selectors.every(selector =>
      getComputedStyle(document.querySelector(`${selector} > [data-x-account-flag="true"]`))
        .fontFamily.split(',').at(-1).trim() === 'sans-serif'), selectors);
    assertSansSerif(await fontSnapshot());
    assert.equal(await page.evaluate(selectors => selectors.every((selector, i) =>
      document.querySelector(`${selector} > [data-x-account-flag="true"]`) ===
        window.originalChips[i]), selectors), true);
  });

test('Firefox renders location tags for mentions in a profile description',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <!doctype html>
      <section>
        <div data-testid="UserName">
          <div id="owner-row"><div dir="ltr">dax</div></div>
          <div tabindex="-1"><div dir="ltr">@thdxr</div></div>
        </div>
        <div data-testid="UserDescription" style="width: 160px">
          <div dir="auto">
            building
            <div style="display: inline"><span id="opencode">
              <a href="/opencode" role="link">@opencode</a>
            </span></div>
            at <div style="display: inline"><span id="anomalyco">
              <a href="/anomalyco" role="link">@anomalyco</a>
            </span></div>
          </div>
        </div>
        <div data-testid="UserProfileHeader_Items">
          <a href="https://t.co/bWom5srB32" data-testid="UserUrl">thdxr.com</a>
        </div>
      </section>
    `);
    await page.evaluate(() => {
      const locations = { thdxr: 'United States', opencode: 'Japan', anomalyco: 'Pakistan' };
      window.lookupHandles = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookupHandles.push(username);
        return { success: true, country: locations[username], accurate: true, createdCountryAccurate: true };
      } } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.waitForFunction(() =>
      document.querySelector('#opencode > a > [data-x-account-flag="true"]') &&
      document.querySelector('#anomalyco > a > [data-x-account-flag="true"]') &&
      document.querySelector('#owner-row > [data-x-account-flag="true"]'));
    assert.deepEqual((await page.evaluate(() => window.lookupHandles)).sort(),
      ['thdxr', 'opencode', 'anomalyco'].sort());
    const snapshot = await page.evaluate(() => {
      const targets = ['#owner-row > [data-x-account-flag]',
        '#opencode > a > [data-x-account-flag]',
        '#anomalyco > a > [data-x-account-flag]'];
      window.originalChips = targets.map(selector => document.querySelector(selector));
      return window.originalChips.map(chip => ({
        text: chip.textContent,
        followedBy: chip.parentElement.tagName === 'A'
          ? chip.parentElement.textContent.replace(chip.textContent, '').trim()
          : chip.nextElementSibling.textContent.trim()
      }));
    });
    assert.deepEqual(snapshot, [
      { text: '🇺🇸 USA', followedBy: 'dax' },
      { text: '🇯🇵 JPN', followedBy: '@opencode' },
      { text: '🇵🇰 PAK', followedBy: '@anomalyco' }
    ]);
    assert.equal(await page.locator('[data-testid="UserUrl"] [data-x-account-flag]').count(), 0);
    const keepsMentionsTogether = await page.evaluate(() =>
      ['#opencode', '#anomalyco'].every(selector => {
        const mention = document.querySelector(`${selector} a[href]`);
        const chip = mention.querySelector('[data-x-account-flag]');
        const text = document.createRange();
        text.selectNodeContents(mention.lastChild);
        const a = chip.getBoundingClientRect();
        const b = text.getBoundingClientRect();
        return a.top < b.bottom && b.top < a.bottom;
      }));
    assert.equal(keepsMentionsTogether, true, 'tags must stay on the same line as mentions');
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => {
      const targets = ['#owner-row > [data-x-account-flag]',
        '#opencode > a > [data-x-account-flag]',
        '#anomalyco > a > [data-x-account-flag]'];
      return targets.every((selector, i) =>
        document.querySelectorAll(selector).length === 1 &&
        document.querySelector(selector) === window.originalChips[i]);
    }), true);
  });

test('Firefox preserves multiple profile mentions sharing an inline parent',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <div data-testid="UserDescription" style="width: 160px">
        <div dir="auto"><span id="mentions">
          <a href="/opencode" role="link">@opencode</a>
          and <a href="/anomalyco" role="link">@anomalyco</a>
        </span></div>
      </div>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async ({ username }) => ({
        success: true, country: username === 'opencode' ? 'Japan' : 'Pakistan',
        accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.waitForTimeout(450);
    const handles = () => page.locator('#mentions a > [data-x-account-flag]')
      .evaluateAll(nodes => nodes.map(node => node.dataset.xAccountHandle));
    assert.deepEqual(await handles(), ['opencode', 'anomalyco']);
    assert.equal(await page.evaluate(() => {
      const bio = document.querySelector('[data-testid="UserDescription"]');
      return bio.scrollWidth <= bio.clientWidth + 1;
    }), true, 'profile mentions should wrap without overflowing');
    await page.evaluate(() => {
      const links = document.querySelectorAll('#mentions a');
      links[1].href = '/opencode';
      links[1].lastChild.textContent = '@opencode';
    });
    await page.waitForFunction(() => {
      const chips = document.querySelectorAll('#mentions a > [data-x-account-flag]');
      return chips.length === 2 && [...chips].every(chip =>
        chip.dataset.xAccountHandle === 'opencode' && chip.textContent === '🇯🇵 JPN');
    });
    const originalChips = await page.locator('#mentions a > [data-x-account-flag]')
      .evaluateAll(nodes => nodes.map(node => node.textContent));
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(300);
    assert.deepEqual(await handles(), ['opencode', 'opencode']);
    assert.deepEqual(await page.locator('#mentions a > [data-x-account-flag]')
      .allTextContents(), originalChips);
    await page.evaluate(() => document.querySelector('#mentions a').remove());
    await page.waitForTimeout(150);
    assert.deepEqual(await handles(), ['opencode']);
    assert.equal(await page.locator('#mentions [data-x-account-flag]').count(), 1);
    await page.evaluate(() => document.querySelector('#mentions a').removeAttribute('href'));
    await page.waitForFunction(() =>
      document.querySelectorAll('#mentions [data-x-account-flag]').length === 0);
    assert.equal(await page.locator('#mentions [data-x-account-flag]').count(), 0);
  });

test('Firefox restores profile link styles and contains long annotated handles',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <div data-testid="UserDescription" style="width: 160px; font: 16px Arial">
        <span id="profile-bio">
          <a id="long" role="link" href="/abcdefghijklmno"
            style="color: rebeccapurple">@abcdefghijklmno</a>
        </span>
      </div>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const badge = '#long > [data-x-account-flag="true"]';
    await page.locator(badge).waitFor();
    assert.equal(await page.evaluate(() => {
      const bio = document.querySelector('[data-testid="UserDescription"]');
      return bio.scrollWidth <= bio.clientWidth + 1;
    }), true, 'a maximum-length username must not overflow the biography');
    assert.equal(await page.locator('#long').evaluate(link =>
      getComputedStyle(link).display), 'inline-flex');
    await page.evaluate(() => {
      const link = document.querySelector('#long');
      link.removeAttribute('href');
      link.lastChild.textContent = 'A longer ordinary description link with spaces';
    });
    await page.waitForFunction(() =>
      !document.querySelector('#long > [data-x-account-flag]'));
    const checkRestored = async () => {
      assert.deepEqual(await page.locator('#long').evaluate(link => ({
        display: link.style.display,
        whiteSpace: link.style.whiteSpace,
        alignItems: link.style.alignItems,
        maxWidth: link.style.maxWidth,
        overflowWrap: link.style.overflowWrap,
        color: link.style.color
      })), {
        display: '', whiteSpace: '', alignItems: '',
        maxWidth: '', overflowWrap: '', color: 'rebeccapurple'
      });
    };
    await checkRestored();
    assert.equal(await page.evaluate(() => {
      const bio = document.querySelector('[data-testid="UserDescription"]');
      return bio.scrollWidth <= bio.clientWidth + 1;
    }), true);
    await page.evaluate(() => {
      const link = document.querySelector('#long');
      link.href = '/abcdefghijklmno';
      link.lastChild.textContent = '@abcdefghijklmno';
    });
    await page.locator(badge).waitFor();
    await page.evaluate(() => {
      const link = document.querySelector('#long');
      link.style.setProperty('display', 'inline-grid', 'important');
      link.style.setProperty('white-space', 'pre-wrap', 'important');
      link.style.setProperty('max-width', '75%', 'important');
      link.lastChild.textContent = 'This is no longer an account mention';
    });
    await page.waitForFunction(() =>
      !document.querySelector('#long > [data-x-account-flag]'));
    assert.deepEqual(await page.locator('#long').evaluate(link => ({
      display: link.style.display,
      displayPriority: link.style.getPropertyPriority('display'),
      whiteSpace: link.style.whiteSpace,
      whiteSpacePriority: link.style.getPropertyPriority('white-space'),
      maxWidth: link.style.maxWidth,
      maxWidthPriority: link.style.getPropertyPriority('max-width'),
      color: link.style.color
    })), {
      display: 'inline-grid', displayPriority: 'important',
      whiteSpace: 'pre-wrap', whiteSpacePriority: 'important',
      maxWidth: '75%', maxWidthPriority: 'important', color: 'rebeccapurple'
    });
  });

test('Firefox contains long location labels and cleans up reused profile links',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const longLocation = 'Some Unknown Region with a Very Very Long Name';
    await page.setContent(`
      <div data-testid="UserDescription" style="width: 160px; font: 16px Arial">
        <div dir="auto" id="profile-bio">
          <a id="long-location" role="link" href="/abcdefghijklmno">@abcdefghijklmno</a>
          <a id="moved" role="link" href="/opencode"
            style="color: rebeccapurple; display: inline-block !important;
              white-space: pre-wrap !important">@opencode</a>
        </div>
      </div>
      <div data-testid="UserCell"><div id="cell-bio" dir="auto"></div></div>
    `);
    await page.evaluate(location => {
      window.browser = { runtime: { sendMessage: async ({ username }) => ({
        success: true, country: username === 'opencode' ? 'Japan' : location,
        accurate: true, createdCountryAccurate: true
      }) } };
    }, longLocation);
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.waitForFunction(() =>
      document.querySelector('#long-location > [data-x-account-flag]') &&
      document.querySelector('#moved > [data-x-account-flag]'));
    assert.equal(await page.evaluate(() => {
      const bio = document.querySelector('[data-testid="UserDescription"]');
      return bio.scrollWidth <= bio.clientWidth + 1;
    }), true, 'unknown long location labels must not overflow narrow biographies');
    assert.equal(await page.locator('#long-location > [data-x-account-flag]')
      .getAttribute('title'), `Account based in ${longLocation} (according to X)`);
    await page.evaluate(() => {
      document.querySelector('#cell-bio').appendChild(document.querySelector('#moved'));
    });
    await page.waitForFunction(() =>
      document.querySelector('#cell-bio > [data-x-account-flag]') &&
      !document.querySelector('#moved > [data-x-account-flag]'));
    assert.equal(await page.locator('#cell-bio [data-x-account-flag]').count(), 1);
    assert.deepEqual(await page.locator('#moved').evaluate(link => ({
      display: link.style.getPropertyValue('display'),
      displayPriority: link.style.getPropertyPriority('display'),
      whiteSpace: link.style.getPropertyValue('white-space'),
      whiteSpacePriority: link.style.getPropertyPriority('white-space'),
      color: link.style.color
    })), {
      display: 'inline-block', displayPriority: 'important',
      whiteSpace: 'pre-wrap', whiteSpacePriority: 'important',
      color: 'rebeccapurple'
    });
  });

test('Firefox renders image-only account names on timeline, post and profile',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section id="timeline" data-testid="User-Name">
        <div id="timeline-name-row">
          <a href="/_voltcrash" role="link"><div dir="ltr"><span>
            <img alt="⚡️" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=">
          </span></div></a>
        </div>
        <a href="/_voltcrash" role="link" tabindex="-1">
          <div dir="ltr">@_voltcrash</div>
        </a>
        <div id="timeline-time" dir="ltr">15h</div>
      </section>
      <section id="post" data-testid="User-Name">
        <div id="post-name-row">
          <a href="/_voltcrash" role="link"><div dir="ltr"><span>
            <img alt="⚡️" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=">
          </span></div></a>
        </div>
        <a href="/_voltcrash" role="link" tabindex="-1">
          <div dir="ltr">@_voltcrash</div>
        </a>
        <div dir="ltr">9:59 PM · Nov 2, 2026</div>
      </section>
      <section id="profile" data-testid="UserName">
        <div id="profile-name-row"><div dir="ltr"><span>
          <img alt="⚡️" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=">
        </span></div></div>
        <div tabindex="-1"><div dir="ltr">@_voltcrash</div></div>
      </section>
    `);
    await page.evaluate(() => {
      window.lookupHandles = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookupHandles.push(username);
        return { success: true, country: 'India', accurate: true, createdCountryAccurate: true };
      } } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });

    const rows = ['#timeline-name-row', '#post-name-row', '#profile-name-row'];
    await page.waitForFunction(rows => rows.every(row =>
      document.querySelector(`${row} > [data-x-account-flag="true"]`)), rows);
    assert.deepEqual(await page.evaluate(rows => rows.map(row => {
      const nameRow = document.querySelector(row);
      const chip = nameRow.firstElementChild;
      return {
        text: chip.textContent,
        handle: chip.dataset.xAccountHandle,
        isFirst: chip.nextElementSibling?.querySelector('img')?.alt === '⚡️',
        count: nameRow.querySelectorAll('[data-x-account-flag="true"]').length
      };
    }), rows), rows.map(() => ({
      text: '🇮🇳 IND', handle: '_voltcrash', isFirst: true, count: 1
    })));
    assert.deepEqual(await page.evaluate(() => window.lookupHandles), ['_voltcrash']);
    assert.equal(await page.locator('#timeline-time [data-x-account-flag]').count(), 0);

    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(200);
    assert.deepEqual(await page.evaluate(rows => rows.map(row =>
      document.querySelectorAll(`${row} > [data-x-account-flag="true"]`).length), rows),
    [1, 1, 1]);
  });

test('Firefox recognises keycap-only emoji image names in every header layout',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const linked = (id, emoji) => `
      <section data-testid="User-Name">
        <div id="${id}"><a href="/Alice" role="link">
          <div dir="ltr"><img alt="${emoji}"></div>
        </a></div>
        <a href="/Alice" role="link" tabindex="-1">@Alice</a>
      </section>`;
    await page.setContent(`
      ${linked('timeline-keycap', '1️⃣')}
      ${linked('post-keycap', '#️⃣')}
      <section data-testid="UserName">
        <div id="profile-keycap"><div dir="ltr"><img alt="*️⃣"></div></div>
        <div tabindex="-1"><div dir="ltr">@Alice</div></div>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const rows = ['#timeline-keycap', '#post-keycap', '#profile-keycap'];
    await page.waitForFunction(rows => rows.every(row =>
      document.querySelector(`${row} > [data-x-account-flag="true"]`)), rows);
    for (const row of rows) {
      assert.deepEqual(await page.locator(`${row} > [data-x-account-flag]`)
        .allTextContents(), ['🇯🇵 JPN']);
    }
  });

test('Firefox annotates public X name-handle pairs without data-testid containers',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    // Faithful to the public logged-out X layout: paired links within a div,
    // one for the name and one for the handle, with no role or tabindex.
    await page.setContent(`
      <section id="public-profile">
        <div id="profile-pair" class="flex items-center gap-1 min-w-0">
          <span id="profile-name" class="flex shrink-0">
            <a href="/_voltcrash" class="x-link">
              <div class="font-bold text-primary">⚡️</div>
            </a>
          </span>
          <span id="profile-handle" class="flex">
            <a href="/_voltcrash"><span>@_voltcrash</span></a>
          </span>
        </div>
      </section>
      <section id="public-post">
        <div class="flex gap-2">
          <a href="/_voltcrash"><div class="x-avatar"><img alt="⚡️"></div></a>
          <div id="post-pair" class="flex flex-col items-start">
            <span id="post-name"><a href="/_voltcrash" class="x-link">
              <div class="font-bold text-primary"><img alt="1️⃣"></div>
            </a></span>
            <span id="post-handle"><a href="/_voltcrash">
              <span>@_voltcrash</span>
            </a></span>
          </div>
        </div>
      </section>
      <div id="avatar-only">
        <span><a href="/Bob"><div class="x-avatar"><img alt="⚡️"></div></a></span>
        <span><a href="/Bob">@Bob</a></span>
      </div>
      <div id="bio"><a href="/Alice">@Alice</a></div>
      <a id="follow" aria-label="Follow" href="/_voltcrash">Follow</a>
    `);
    await page.evaluate(() => {
      window.lookupHandles = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookupHandles.push(username);
        return { success: true,
          country: username === 'alice' ? 'Japan' : 'India', accurate: true, createdCountryAccurate: true };
      } } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const profile = '#profile-name > [data-x-account-flag="true"]';
    const post = '#post-name > [data-x-account-flag="true"]';
    await page.waitForFunction(([a, b]) =>
      document.querySelector(a) && document.querySelector(b), [profile, post]);
    assert.equal(await page.locator(profile).textContent(), '🇮🇳 IND');
    assert.equal(await page.locator(post).textContent(), '🇮🇳 IND');
    for (const row of ['#profile-name', '#post-name']) {
      assert.equal(await page.locator(row).evaluate(element => {
        const badge = element.querySelector(':scope > [data-x-account-flag]');
        const name = badge?.nextElementSibling;
        if (!name) return false;
        const a = badge.getBoundingClientRect();
        const b = name.getBoundingClientRect();
        return Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
      }), true, row + ' badge and display name must overlap vertically');
    }
    for (const selector of ['#avatar-only', '#bio', '#follow', '#profile-handle', '#post-handle']) {
      assert.equal(await page.locator(`${selector} [data-x-account-flag]`).count(), 0);
    }
    assert.deepEqual(await page.evaluate(() => window.lookupHandles), ['_voltcrash']);

    // React may reuse a public-name row for a different account.
    await page.evaluate(() => {
      document.querySelector('#profile-name a').href = '/Alice';
      document.querySelector('#profile-name a div').textContent = 'Alice';
      document.querySelector('#profile-handle a').href = '/Alice';
      document.querySelector('#profile-handle a span').textContent = '@Alice';
    });
    await page.waitForFunction(selector => {
      const chip = document.querySelector(selector);
      return chip?.dataset.xAccountHandle === 'alice' && chip.textContent === '🇯🇵 JPN';
    }, profile);
    assert.equal(await page.locator(post).textContent(), '🇮🇳 IND');
    assert.deepEqual(await page.locator('#profile-name [data-x-account-flag]')
      .allTextContents(), ['🇯🇵 JPN']);
    assert.deepEqual(await page.evaluate(() => window.lookupHandles), ['_voltcrash', 'alice']);
  });

test('Firefox keeps Relay quote chips separate from the outer post as X reuses a card',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <article>
        <div>
          <span id="outer"><a href="/Alice"><div dir="auto">Alice</div></a></span>
          <span><a href="/Alice" tabindex="-1"><span dir="ltr">@Alice</span></a></span>
        </div>
        <div data-slot="embedded-tweet-frame" role="link" data-href="/Bob/status/123">
          <a aria-hidden="true" tabindex="-1" href="/Bob/status/123"></a>
          <article>
            <div class="x-middot-group">
              <div data-anchor-to-hovered-child>
                <div class="x-avatar"><img alt="@Bob"></div>
                <div>
                  <span id="quoted"><div dir="auto">Bob</div></span>
                  <span><span id="handle" dir="ltr">@bob</span></span>
                </div>
              </div>
              <span><span>13h</span></span>
            </div>
            <div dir="auto"><a href="/Other">@Other</a></div>
          </article>
        </div>
      </article>
    `);
    await page.evaluate(() => {
      window.lookups = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookups.push(username);
        return { success: true, country: { alice: 'Japan', bob: 'Canada', carol: 'France' }[username] };
      } } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const outer = page.locator('#outer > [data-x-account-flag]');
    const quoted = page.locator('#quoted > [data-x-account-flag]');
    await outer.waitFor();
    assert.deepEqual(await page.evaluate(() => window.lookups.sort()), ['alice', 'bob']);
    assert.equal(await outer.textContent(), '🇯🇵 JPN');
    assert.equal(await quoted.textContent(), '🇨🇦 CAN');
    assert.equal(await quoted.evaluate(chip => chip.nextElementSibling.textContent), 'Bob');

    // During recycling, the visible handle and the card URL can change in separate renders.
    await page.evaluate(() => {
      document.querySelector('#quoted > div').textContent = 'Carol';
      document.querySelector('#handle').textContent = '@Carol';
    });
    await quoted.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.lookups.sort()), ['alice', 'bob']);
    await page.locator('[data-slot="embedded-tweet-frame"]').evaluate(card => {
      card.dataset.href = '/Carol/status/456';
    });
    await quoted.waitFor();
    assert.deepEqual(await page.locator('[data-x-account-flag]').allTextContents(),
      ['🇯🇵 JPN', '🇫🇷 FRA']);
    assert.deepEqual(await page.evaluate(() => window.lookups.sort()), ['alice', 'bob', 'carol']);
  });

test('Firefox matches nested quote authors to their own status URLs',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <div data-slot="embedded-tweet-frame" class="embedded-tweet" role="link" data-href="/Studio/status/123">
        <article>
          <div class="x-middot-group">
            <div>
              <span id="studio">
                <div dir="auto">Studio</div>
                <div><span aria-label="Verified account"></span>
                  <a href="/Company"><img alt="Company"></a>
                </div>
              </span>
              <span><span dir="ltr">@Studio</span></span>
            </div>
          </div>
          <div>Replying to <a href="/Studio"><span dir="ltr">@Studio</span></a></div>
          <div class="embedded-tweet" role="link" data-href="/Alice/status/456">
            <div class="x-avatar"><img alt="@Alice"></div>
            <div class="x-middot-group">
              <div>
                <span id="nested"><div dir="auto">Alice</div></span>
                <span><span id="nested-handle" dir="ltr">@Alice</span></span>
              </div>
              <span><span>8h</span></span>
            </div>
          </div>
        </article>
      </div>
    `);
    await page.evaluate(() => {
      window.lookups = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookups.push(username);
        return { success: true, country: username === 'alice' ? 'Canada' : 'United States' };
      } } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const studio = page.locator('#studio > [data-x-account-flag]');
    const nested = page.locator('#nested > [data-x-account-flag]');
    await studio.waitFor();
    assert.deepEqual(await page.evaluate(() => window.lookups.toSorted()), ['alice', 'studio']);
    assert.equal(await studio.textContent(), '🇺🇸 USA');
    assert.equal(await nested.textContent(), '🇨🇦 CAN');
    assert.equal(await page.locator('[data-x-account-flag]').count(), 2);

    // A stale inner handle must not fall back to the enclosing quote's URL.
    await page.locator('#nested-handle').evaluate(node => { node.textContent = '@Studio'; });
    await nested.waitFor({ state: 'detached' });
    assert.equal(await studio.textContent(), '🇺🇸 USA');
  });

test('Firefox annotates the plain-text main header of a public X profile',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    // Use a fulfilled X URL to exercise route scoping without remote traffic.
    await page.route('https://x.com/_voltcrash', route => route.fulfill({
      status: 200, contentType: 'text/html',
      body: `
        <header id="public-profile-main">
          <div class="min-w-0 flex flex-col items-start">
            <span id="main-name"><h1 class="text-headline1">⚡️</h1></span>
            <span><span id="main-handle">@_voltcrash</span></span>
          </div>
        </header>
        <h1 id="login-heading">Log in or sign up for X</h1>
        <div id="stray-handle"><span>@Alice</span></div>
      `
    }));
    await page.goto('https://x.com/_voltcrash');
    await page.evaluate(() => {
      window.lookupHandles = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookupHandles.push(username);
        return { success: true,
          country: username === '_voltcrash' ? 'India' : 'Japan', accurate: true, createdCountryAccurate: true };
      } } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const badge = '#main-name > [data-x-account-flag="true"]';
    await page.locator(badge).waitFor();
    assert.equal(await page.locator(badge).textContent(), '🇮🇳 IND');
    assert.equal(await page.locator('#main-name').evaluate(row => {
      const chip = row.querySelector(':scope > [data-x-account-flag]');
      const name = row.querySelector('h1');
      const a = chip.getBoundingClientRect();
      const b = name.getBoundingClientRect();
      return Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
    }), true, 'main profile header chip must appear on the name line');
    assert.equal(await page.locator('#main-name > [data-x-account-flag]').count(), 1);
    assert.equal(await page.locator('#login-heading [data-x-account-flag]').count(), 0);
    assert.equal(await page.locator('#stray-handle [data-x-account-flag]').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.lookupHandles), ['_voltcrash']);

    // A display name may begin with @ without being the account handle.
    await page.evaluate(() => {
      document.querySelector('#main-name h1').textContent = '@Awesome Studio';
    });
    await page.waitForTimeout(200);
    assert.deepEqual(await page.locator('#main-name > [data-x-account-flag]')
      .allTextContents(), ['🇮🇳 IND']);

    // An image-only keycap name is still a valid main-profile display name.
    await page.evaluate(() => {
      document.querySelector('#main-name h1').innerHTML = '<img alt="1️⃣">';
    });
    await page.waitForTimeout(200);
    assert.deepEqual(await page.locator('#main-name > [data-x-account-flag]')
      .allTextContents(), ['🇮🇳 IND']);

    // A client-side navigation must not leave the old account's badge behind.
    await page.evaluate(() => {
      history.pushState({}, '', '/Alice');
      document.querySelector('#main-handle').textContent = '@Alice';
    });
    await page.waitForFunction(selector => {
      const chip = document.querySelector(selector);
      return chip?.dataset.xAccountHandle === 'alice' && chip.textContent === '🇯🇵 JPN';
    }, badge);
    assert.deepEqual(await page.locator('#main-name > [data-x-account-flag]')
      .allTextContents(), ['🇯🇵 JPN']);
    assert.deepEqual(await page.evaluate(() => window.lookupHandles),
      ['_voltcrash', 'alice']);
  });

test('Firefox keeps location chips off profile timeline headings',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('https://x.com/Alice', route => route.fulfill({
      contentType: 'text/html',
      body: `
        <div data-testid="primaryColumn">
          <div data-testid="UserName">
            <div id="profile-name"><div dir="ltr">Alice</div></div>
            <div tabindex="-1"><div dir="ltr">@Alice</div></div>
          </div>
          <section role="region" aria-labelledby="accessible-list-1">
            <h1 id="accessible-list-1" role="heading" aria-level="1">Alice’s posts</h1>
            <div aria-label="Timeline: Alice’s posts">
              <article data-testid="tweet">
                <div data-testid="User-Name">
                  <div id="post-name"><a href="/Alice">Alice</a></div>
                  <a tabindex="-1" href="/Alice"><span>@Alice</span></a>
                </div>
              </article>
            </div>
          </section>
        </div>
      `
    }));
    await page.goto('https://x.com/Alice');
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'United States', source: 'Web',
        accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.locator('#profile-name > [data-x-account-flag]').waitFor();
    await page.locator('#post-name > [data-x-account-flag]').waitFor();
    assert.equal(await page.locator('section[role="region"] > [data-x-account-flag]').count(), 0);
  });

test('Firefox prefers the account name over avatar and unrelated image links',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="UserCell" id="alice">
        <div id="avatar-row"><a href="/Alice" role="link"><img alt="Profile photo"></a></div>
        <div id="alice-name"><a href="/Alice" role="link">Alice</a></div>
        <a href="/Alice" role="link" tabindex="-1">@Alice</a>
      </section>
      <section data-testid="UserCell" id="avatar-only">
        <div data-testid="UserAvatar-Container-Bob">
          <a href="/Bob" role="link"><img alt="Profile photo"></a>
        </div>
        <a href="/Bob" role="link" tabindex="-1">@Bob</a>
      </section>
      <section data-testid="UserName" id="profile">
        <div id="misc-row"><div dir="ltr"><img alt="Unrelated icon"></div></div>
        <div id="profile-name"><div dir="ltr"><img alt="⚡️"></div></div>
        <div tabindex="-1"><div dir="ltr">@_voltcrash</div></div>
      </section>
      <section data-testid="UserName" id="mixed">
        <div id="mixed-avatar"><a href="/Eve" role="link">
          <img src="https://pbs.twimg.com/profile_images/123/avatar.jpg" alt="⚡️">
        </a></div>
        <div id="mixed-name"><div dir="ltr">Eve</div></div>
        <a href="/Eve" role="link" tabindex="-1">@Eve</a>
      </section>
      <section data-testid="User-Name" id="affiliate">
        <div id="affiliate-name"><a href="/Starlink" role="link">
          <div dir="ltr"><span>Starlink</span></div>
          <div dir="ltr"><div tabindex="0" role="link">
            <img src="https://pbs.twimg.com/profile_images/456/spacex_bigger.jpg" alt="">
          </div></div>
        </a></div>
        <a href="/Starlink" role="link" tabindex="-1">@Starlink</a>
      </section>
    `);
    await page.evaluate(() => {
      window.lookupHandles = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookupHandles.push(username);
        return { success: true, country: 'India', accurate: true, createdCountryAccurate: true };
      } } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.waitForFunction(() =>
      document.querySelector('#alice-name > [data-x-account-flag]') &&
      document.querySelector('#profile-name > [data-x-account-flag]') &&
      document.querySelector('#mixed-name > [data-x-account-flag]') &&
      document.querySelector('#affiliate-name > [data-x-account-flag]'));
    assert.equal(await page.locator('#avatar-row [data-x-account-flag]').count(), 0);
    assert.equal(await page.locator('#avatar-only [data-x-account-flag]').count(), 0);
    assert.equal(await page.locator('#misc-row [data-x-account-flag]').count(), 0);
    assert.equal(await page.locator('#mixed-avatar [data-x-account-flag]').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.lookupHandles.sort()),
      ['_voltcrash', 'alice', 'eve', 'starlink']);
  });

test('Firefox reconciles reused name rows and observes emoji alt changes',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="User-Name">
        <div id="name-row"><a id="name" href="/Alice" role="link">
          <div dir="ltr"><img id="emoji" alt="⚡️"></div>
        </a></div>
        <a id="handle" href="/Alice" role="link" tabindex="-1">
          <div dir="ltr">@Alice</div>
        </a>
      </section>
    `);
    await page.evaluate(() => {
      window.lookupHandles = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookupHandles.push(username);
        return { success: true,
          country: username === 'alice' ? 'India' : 'Japan', accurate: true, createdCountryAccurate: true };
      } } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const selector = '#name-row > [data-x-account-flag="true"]';
    await page.locator(selector).waitFor();
    assert.equal(await page.locator(selector).textContent(), '🇮🇳 IND');

    // React may reuse the element while the new account has no display name.
    await page.evaluate(() => {
      document.querySelector('#name').setAttribute('href', '/Bob');
      document.querySelector('#handle').setAttribute('href', '/Bob');
      document.querySelector('#handle div').textContent = '@Bob';
      document.querySelector('#emoji').alt = '';
    });
    await page.waitForFunction(() =>
      !document.querySelector('#name-row > [data-x-account-flag]'));
    assert.equal(await page.locator(selector).count(), 0);

    // An alt-only update must be sufficient to discover the new display name.
    await page.evaluate(() => { document.querySelector('#emoji').alt = '⚡️'; });
    await page.waitForFunction(() =>
      document.querySelector('#name-row > [data-x-account-flag]')?.textContent === '🇯🇵 JPN');
    assert.deepEqual(await page.evaluate(() => window.lookupHandles), ['alice', 'bob']);

    await page.evaluate(() => { document.querySelector('#emoji').alt = ''; });
    await page.waitForFunction(() =>
      !document.querySelector('#name-row > [data-x-account-flag]'));
    assert.equal(await page.locator(selector).count(), 0);
  });

test('Firefox keeps UserCell header badges out of same-account biography links',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="UserCell">
        <div id="name-row"><a href="/Alice" role="link">Alice</a></div>
        <div><a href="/Alice" role="link" tabindex="-1">@Alice</a></div>
        <div dir="auto" id="bio"><a href="/Alice" role="link">
          Read Alice's posts</a></div>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'India', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.locator('#name-row > [data-x-account-flag]').waitFor();
    assert.equal(await page.locator('#name-row > [data-x-account-flag]').textContent(),
      '🇮🇳 IND');
    assert.equal(await page.locator('#bio [data-x-account-flag]').count(), 0);
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(200);
    assert.equal(await page.locator('#name-row > [data-x-account-flag]').count(), 1);
    assert.equal(await page.locator('#bio [data-x-account-flag]').count(), 0);
  });

test('Firefox keeps quoted-post name badges ahead of affiliation images',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="User-Name" id="text-name">
        <div id="true-name"><div dir="ltr">Alice</div></div>
        <div id="affiliation"><div dir="ltr">
          <img alt="Affiliated with ExampleCorp"></div></div>
        <div tabindex="-1"><div dir="ltr">@Alice</div></div>
      </section>
      <section data-testid="User-Name" id="image-name">
        <div id="unrelated"><div dir="ltr"><img alt="Unrelated icon"></div></div>
        <div id="emoji-name"><div dir="ltr"><img alt="⚡️"></div></div>
        <div id="second-affiliation"><div dir="ltr">
          <img alt="Affiliated with ExampleCorp"></div></div>
        <div id="text-affiliation"><div dir="ltr">ExampleCorp affiliated</div></div>
        <div tabindex="-1"><div dir="ltr">@_voltcrash</div></div>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async ({ username }) => ({
        success: true, country: username === 'alice' ? 'Japan' : 'India',
        accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.waitForFunction(() =>
      document.querySelector('#true-name > [data-x-account-flag]') &&
      document.querySelector('#emoji-name > [data-x-account-flag]'));
    assert.equal(await page.locator('#true-name > [data-x-account-flag]').textContent(),
      '🇯🇵 JPN');
    assert.equal(await page.locator('#emoji-name > [data-x-account-flag]').textContent(),
      '🇮🇳 IND');
    for (const selector of ['#affiliation', '#unrelated', '#second-affiliation', '#text-affiliation']) {
      assert.equal(await page.locator(selector + ' [data-x-account-flag]').count(), 0);
    }
  });

test('Firefox ignores emoji-bearing avatar and affiliation decorations before names',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="UserName">
        <div id="avatar-row" class="user-avatar"><div dir="ltr">
          <img alt="⚡️"></div></div>
        <div id="real-name"><div dir="ltr">Alice</div></div>
        <div tabindex="-1"><div dir="ltr">@Alice</div></div>
      </section>
      <section data-testid="User-Name">
        <div id="quote-row"><div dir="ltr">
          <img alt="✨ affiliation"></div></div>
        <div id="tweet-name"><div dir="ltr">Bob</div></div>
        <div tabindex="-1"><div dir="ltr">@Bob</div></div>
      </section>
      <section data-testid="User-Name">
        <div id="affiliation-icon" data-testid="AffiliationBadge"><div dir="ltr">
          <img alt="✨"></div></div>
        <div id="emoji-real-name"><div dir="ltr"><img alt="⚡️"></div></div>
        <div tabindex="-1"><div dir="ltr">@Carol</div></div>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const expected = ['#real-name', '#tweet-name', '#emoji-real-name'];
    await page.waitForFunction(rows => rows.every(row =>
      document.querySelector(`${row} > [data-x-account-flag="true"]`)), expected);
    for (const id of expected) {
      assert.deepEqual(await page.locator(`${id} > [data-x-account-flag]`)
        .allTextContents(), ['🇯🇵 JPN']);
    }
    for (const id of ['#avatar-row', '#quote-row', '#affiliation-icon']) {
      assert.equal(await page.locator(`${id} [data-x-account-flag]`).count(), 0);
    }
  });

test('Firefox preserves legitimate account names containing affiliation-related words',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="UserName">
        <div id="plain-name"><div dir="ltr">Affiliate Network</div></div>
        <div tabindex="-1"><div dir="ltr">@Alice</div></div>
      </section>
      <section data-testid="UserCell">
        <div id="linked-name"><a href="/Bob" role="link">Affiliated Artists</a></div>
        <a href="/Bob" role="link" tabindex="-1">@Bob</a>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    for (const row of ['#plain-name', '#linked-name']) {
      await page.locator(`${row} > [data-x-account-flag]`).waitFor();
      assert.deepEqual(await page.locator(`${row} > [data-x-account-flag]`)
        .allTextContents(), ['🇯🇵 JPN']);
    }
  });

test('Firefox does not reveal hidden account-name rows to insert badges',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <style>.hidden, .collapsed { display: none; }</style>
      <section data-testid="User-Name">
        <div id="row" class="hidden">
          <a href="/Alice" role="link">Alice</a>
        </div>
        <a href="/Alice" role="link" tabindex="-1">@Alice</a>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.waitForTimeout(350);
    assert.equal(await page.locator('#row').evaluate(node =>
      getComputedStyle(node).display), 'none');
    assert.equal(await page.locator('#row [data-x-account-flag]').count(), 0);

    await page.evaluate(() => document.querySelector('#row').classList.remove('hidden'));
    await page.locator('#row > [data-x-account-flag]').waitFor();
    assert.equal(await page.locator('#row').evaluate(node =>
      getComputedStyle(node).display), 'flex');

    await page.evaluate(() => document.querySelector('#row').classList.add('collapsed'));
    await page.waitForFunction(() => !document.querySelector('#row [data-x-account-flag]'));
    assert.equal(await page.locator('#row').evaluate(node =>
      getComputedStyle(node).display), 'none');
  });

test('Firefox detects unlinked public profile headers on profile subroutes',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('https://x.com/Alice/**', route => route.fulfill({
      status: 200, contentType: 'text/html',
      body: `
        <div>
          <span id="profile-name"><h1>Alice</h1></span>
          <span><span>@Alice</span></span>
        </div>
      `
    }));
    for (const tab of ['media', 'with_replies', 'likes', 'highlights', 'articles']) {
      await page.goto('https://x.com/Alice/' + tab);
      await page.evaluate(() => {
        window.browser = { runtime: { sendMessage: async () => ({
          success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
        }) } };
      });
      await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
      await page.locator('#profile-name > [data-x-account-flag]').waitFor();
      assert.deepEqual(await page.locator('#profile-name > [data-x-account-flag]')
        .allTextContents(), ['🇯🇵 JPN'], 'profile tab: ' + tab);
    }
  });

test('Firefox distinguishes @-prefixed account names from handle elements',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="UserName">
        <div id="plain-name"><div dir="ltr">@Awesome Studio</div></div>
        <div tabindex="-1"><div dir="ltr">@Alice</div></div>
      </section>
      <section data-testid="User-Name">
        <div id="same-name"><div dir="ltr">@Bob</div></div>
        <div tabindex="-1"><div dir="ltr">@Bob</div></div>
      </section>
      <section data-testid="UserCell">
        <div id="linked-name"><a href="/Carol" role="link">@Design Studio</a></div>
        <a href="/Carol" tabindex="-1" role="link">@Carol</a>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    for (const row of ['#plain-name', '#same-name', '#linked-name']) {
      await page.locator(`${row} > [data-x-account-flag]`).waitFor();
      assert.deepEqual(await page.locator(`${row} > [data-x-account-flag]`)
        .allTextContents(), ['🇯🇵 JPN']);
    }
    assert.equal(await page.locator('[tabindex="-1"] [data-x-account-flag]').count(), 0);
  });

test('Firefox restores original header row layout when chips disappear',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="User-Name">
        <div id="row" style="flex-direction: column; align-items: flex-end">
          <a id="name" href="/Alice" role="link"><div dir="ltr">Alice</div></a>
        </div>
        <a href="/Alice" role="link" tabindex="-1">@Alice</a>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    const badge = '#row > [data-x-account-flag]';
    await page.locator(badge).waitFor();
    assert.deepEqual(await page.locator('#row').evaluate(row => ({
      display: getComputedStyle(row).display,
      flex: getComputedStyle(row).flexDirection,
      align: getComputedStyle(row).alignItems,
      inlineFlex: row.style.flexDirection, inlineAlign: row.style.alignItems
    })), { display: 'flex', flex: 'row', align: 'center',
      inlineFlex: 'column', inlineAlign: 'flex-end' });

    await page.evaluate(() => document.querySelector('#name').removeAttribute('href'));
    await page.waitForFunction(() => !document.querySelector('#row [data-x-account-flag]'));
    assert.deepEqual(await page.locator('#row').evaluate(row => ({
      display: getComputedStyle(row).display, flex: row.style.flexDirection, align: row.style.alignItems
    })), { display: 'block', flex: 'column', align: 'flex-end' });

    await page.evaluate(() => document.querySelector('#name').href = '/Alice');
    await page.locator(badge).waitFor();
    assert.deepEqual(await page.locator('#row').evaluate(row => ({
      display: getComputedStyle(row).display,
      flex: getComputedStyle(row).flexDirection,
      align: getComputedStyle(row).alignItems,
      inlineFlex: row.style.flexDirection, inlineAlign: row.style.alignItems
    })), { display: 'flex', flex: 'row', align: 'center',
      inlineFlex: 'column', inlineAlign: 'flex-end' });
    await page.evaluate(() => document.querySelector('#name').removeAttribute('href'));
    await page.waitForFunction(() => !document.querySelector('#row [data-x-account-flag]'));
    assert.deepEqual(await page.locator('#row').evaluate(row => ({
      display: getComputedStyle(row).display, flex: row.style.flexDirection, align: row.style.alignItems
    })), { display: 'block', flex: 'column', align: 'flex-end' });

    // X removes entire virtualized timeline rows, sometimes leaving the badge
    // inside the detached node. Drop its retained style-tracking entry too.
    await page.evaluate(() => document.querySelector('#name').href = '/Alice');
    await page.locator(badge).waitFor();
    await page.evaluate(() => {
      window.detachedRow = document.querySelector('#row');
      window.detachedRow.parentElement.remove();
    });
    await page.waitForFunction(() =>
      window.detachedRow.style.flexDirection === 'column' &&
      window.detachedRow.style.alignItems === 'flex-end');
    assert.equal(await page.locator('#row').count(), 0);
  });

test('Firefox prefers a linked textual name over an adjacent unmarked emoji image',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="UserName">
        <div id="decoration"><div dir="ltr"><img alt="✨"></div></div>
        <div id="actual-name"><a href="/Alice"><div dir="ltr">Alice</div></a></div>
        <div tabindex="-1"><div dir="ltr">@Alice</div></div>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.locator('#actual-name > [data-x-account-flag]').waitFor();
    assert.equal(await page.locator('#decoration [data-x-account-flag]').count(), 0);
    assert.deepEqual(await page.locator('#actual-name > [data-x-account-flag]')
      .allTextContents(), ['🇯🇵 JPN']);
  });

test('Firefox keeps emoji-only name chips off adjacent metadata',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="UserName">
        <div id="emoji-name"><a href="/Alice"><div dir="ltr">
          <img alt="⚡️"></div></a></div>
        <div id="metadata"><div dir="ltr">Trusted organization</div></div>
        <div tabindex="-1"><div dir="ltr">@Alice</div></div>
      </section>
      <section data-testid="UserName" id="ambiguous">
        <div id="unlinked-image"><div dir="ltr"><img alt="⚡️"></div></div>
        <div id="unlinked-text"><div dir="ltr">Trusted organization</div></div>
        <div tabindex="-1"><div dir="ltr">@Bob</div></div>
      </section>
    `);
    await page.evaluate(() => {
      window.lookupHandles = [];
      window.browser = { runtime: { sendMessage: async ({ username }) => {
        window.lookupHandles.push(username);
        return { success: true, country: 'Japan', accurate: true, createdCountryAccurate: true };
      } } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.locator('#emoji-name > [data-x-account-flag]').waitFor();
    assert.deepEqual(await page.locator('#emoji-name > [data-x-account-flag]')
      .allTextContents(), ['🇯🇵 JPN']);
    await page.waitForTimeout(200);
    for (const row of ['#metadata', '#unlinked-image', '#unlinked-text']) {
      assert.equal(await page.locator(`${row} [data-x-account-flag]`).count(), 0, row);
    }
    assert.deepEqual(await page.evaluate(() => window.lookupHandles), ['alice']);
  });

test('Firefox annotates quoted-post native name links without explicit roles',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="User-Name">
        <div id="name-row"><a href="/Alice"><div dir="ltr">Alice</div></a></div>
        <div tabindex="-1"><div dir="ltr">@Alice</div></div>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'India', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.locator('#name-row > [data-x-account-flag]').waitFor();
    assert.deepEqual(await page.locator('#name-row > [data-x-account-flag]')
      .allTextContents(), ['🇮🇳 IND']);
    assert.equal(await page.locator('#name-row a [data-x-account-flag]').count(), 0);
  });

test('Firefox rescans rows revealed solely by an inline display change',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="User-Name">
        <div id="row" style="display: none">
          <a href="/Alice" role="link">Alice</a>
        </div>
        <a href="/Alice" tabindex="-1">@Alice</a>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'India', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.waitForTimeout(160);
    assert.equal(await page.locator('#row [data-x-account-flag]').count(), 0);
    await page.evaluate(() => { document.querySelector('#row').style.display = 'block'; });
    await page.locator('#row > [data-x-account-flag]').waitFor();
    assert.deepEqual(await page.locator('#row > [data-x-account-flag]')
      .allTextContents(), ['🇮🇳 IND']);
    await page.waitForTimeout(250);
    assert.equal(await page.locator('#row > [data-x-account-flag]').count(), 1);
  });

test('Firefox keeps new site inline layout values after badge removal',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <section data-testid="User-Name">
        <div id="row" style="flex-direction:column;align-items:flex-start">
          <a id="name" href="/Alice" role="link">Alice</a>
        </div>
        <a href="/Alice" tabindex="-1">@Alice</a>
      </section>
    `);
    await page.evaluate(() => {
      window.browser = { runtime: { sendMessage: async () => ({
        success: true, country: 'Japan', accurate: true, createdCountryAccurate: true
      }) } };
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });
    await page.locator('#row > [data-x-account-flag]').waitFor();
    await page.evaluate(() => {
      const row = document.querySelector('#row');
      row.style.flexDirection = 'row-reverse';
      row.style.alignItems = 'flex-end';
    });
    assert.deepEqual(await page.locator('#row').evaluate(row => [
      getComputedStyle(row).flexDirection, getComputedStyle(row).alignItems
    ]), ['row', 'center']);
    await page.evaluate(() => document.querySelector('#name').removeAttribute('href'));
    await page.waitForFunction(() => !document.querySelector('#row [data-x-account-flag]'));
    assert.deepEqual(await page.locator('#row').evaluate(row => [
      row.style.flexDirection, row.style.alignItems,
      getComputedStyle(row).flexDirection, getComputedStyle(row).alignItems
    ]), ['row-reverse', 'flex-end', 'row-reverse', 'flex-end']);
  });

test('Firefox auto-blocks visible Relay authors and collapses only their unavailable timeline rows',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('https://x.com/home', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `
        <!doctype html>
        <html lang="en">
        <body>
          <ul>
            <li data-index="26" style="position: absolute; width: 100%">
              <article class="flex flex-col gap-1">
                <div class="flex items-center gap-1 min-w-0">
                  <span id="name-row" class="max-w-full min-w-0 flex shrink-0 items-center gap-1">
                    <a id="author-link" class="x-link" href="/trebelloffline">
                      <div dir="auto">Trebell</div>
                    </a>
                  </span>
                  <span class="flex max-w-full min-w-0 items-center gap-2">
                    <a class="x-link" tabindex="-1" href="/trebelloffline">
                      <span dir="ltr">@trebelloffline</span>
                    </a>
                  </span>
                </div>
              </article>
            </li>
          </ul>
        </body>
        </html>
      `
    }));
    await page.route('https://api.x.com/1.1/blocks/create.json', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: {
        'access-control-allow-origin': 'https://x.com',
        'access-control-allow-credentials': 'true'
      },
      body: JSON.stringify({ id_str: '1274427049155784710' })
    }));
    await page.goto('https://x.com/home');
    await page.evaluate(() => {
      document.cookie = 'twid=u%3D1; path=/';
      document.cookie = 'ct0=test-csrf-token; path=/';
      const records = new Map([
        ['User:1274427049155784710', {
          __id: 'User:1274427049155784710',
          __typename: 'User',
          rest_id: '1274427049155784710',
          core: { __ref: 'client:User:1274427049155784710:core' }
        }],
        ['client:User:1274427049155784710:core', {
          __id: 'client:User:1274427049155784710:core',
          screen_name: 'trebelloffline'
        }]
      ]);
      function proxy(id) {
        const data = records.get(id);
        if (!data) return undefined;
        return {
          __id: id,
          getValue: k => data[k],
          setValue: (v, k) => { data[k] = v; },
          getLinkedRecord: k => data[k]?.__ref ? proxy(data[k].__ref) : undefined,
          setLinkedRecord: (rec, k) => { data[k] = { __ref: rec.__id }; }
        };
      }
      const env = {
        getStore: () => ({ getSource: () => ({ get: id => records.get(id) }) }),
        commitUpdate(updater) {
          updater({
            get: id => proxy(id),
            create: (id, typename) => {
              records.set(id, { __id: id, __typename: typename });
              return proxy(id);
            }
          });
        }
      };
      window.__relayRecords = records;
      window.wrappedJSObject = window;
      const authorLink = document.querySelector('#author-link');
      authorLink.wrappedJSObject = authorLink;
      authorLink['__reactFiber$test'] = {
        memoizedProps: { user: { rest_id: '1274427049155784710', __id: 'User:1274427049155784710' } },
        return: {
          memoizedProps: { value: { viewerId: '1', isLoggedIn: true, viewer: { userId: '1' } } },
          return: {
            memoizedProps: { environment: env },
            return: { memoizedProps: { router: { options: { context: { relayEnvironment: env, isAuthenticated: true, viewerId: '1' } } } } }
          }
        }
      };
      // X updates every mounted post by this author, including offscreen rows.
      const row = authorLink.closest('li');
      for (const index of [27, 28, 29]) {
        const copy = row.cloneNode(true);
        copy.dataset.index = index;
        copy.style.transform = 'translateY(1719px)';
        copy.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
        const link = copy.querySelector('a');
        link.wrappedJSObject = link;
        link['__reactFiber$test'] = authorLink['__reactFiber$test'];
        if (index === 28) copy.querySelector('article > div').dataset.slot = 'embedded-tweet-frame';
        if (index === 29) {
          // Same handle, different rendered account.
          link['__reactFiber$test'] = {
            memoizedProps: { user: { rest_id: '42', core: { screen_name: 'trebelloffline' } } },
            return: authorLink['__reactFiber$test'].return
          };
        }
        row.parentElement.append(copy);
      }
      window.lookupCalls = [];
      window.browser = {
        storage: {
          local: { async get(defaults) { return { ...defaults, autoBlockSouthAsia: true }; } },
          onChanged: { addListener() {} }
        },
        runtime: {
          async sendMessage(message) {
            window.lookupCalls.push(message);
            return {
              success: true, country: 'India', source: 'India Android App',
              accurate: true, createdCountryAccurate: true
            };
          }
        }
      };
    });
    const blockRequest = page.waitForRequest(req =>
      req.url() === 'https://api.x.com/1.1/blocks/create.json' && req.method() === 'POST');
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });

    const req = await blockRequest;
    assert.equal(req.postData(), 'user_id=1274427049155784710');
    assert.equal(req.headers()['x-csrf-token'], 'test-csrf-token');
    assert.equal(req.headers()['x-twitter-auth-type'], 'OAuth2Session');
    await page.waitForFunction(() => {
      const rec = window.__relayRecords.get('User:1274427049155784710');
      const rel = rec?.relationship_perspectives?.__ref &&
        window.__relayRecords.get(rec.relationship_perspectives.__ref);
      return rel?.blocking === true;
    });
    assert.equal(await page.locator('#name-row > [data-x-account-flag]').textContent(), '🇮🇳 IND');
    assert.deepEqual(await page.evaluate(() =>
      window.lookupCalls.filter(c => c.type === 'lookup-id').map(c => c.userId)),
    ['1274427049155784710']);

    // Relay replaces the article with a placeholder that carries no author ID.
    await page.evaluate(() => {
      const list = document.querySelector('ul');
      list.insertAdjacentHTML('beforeend', '<li data-index="30"></li>');
      for (const row of list.children) {
        row.innerHTML = `<div><div class="flex flex-col"><div class="border-b border-divider">
          <div class="bg-secondary overflow-hidden rounded-md">
            <div class="text-body text-secondary">This post is unavailable.</div>
          </div>
        </div></div></div>`;
      }
    });
    for (const index of [26, 27]) {
      const row = page.locator(`li[data-index="${index}"]`);
      await row.locator('.text-secondary').waitFor({ state: 'hidden', timeout: 3000 });
      assert.equal(await row.evaluate(node => node.offsetHeight), 1);
    }
    for (const index of [28, 29, 30]) {
      assert.equal(await page.locator(`li[data-index="${index}"] .text-secondary`).isVisible(), true);
    }

    // Reuse the same DOM nodes for a normal post and an unrelated placeholder.
    await page.locator('li[data-index="26"]').evaluate(row => {
      row.innerHTML = '<article>Another post</article>';
    });
    await page.locator('li[data-index="26"] article').waitFor();
    await page.locator('li[data-index="27"]').evaluate(row => { row.dataset.index = '31'; });
    await page.locator('li[data-index="31"] .text-secondary').waitFor();
  });

test('Firefox auto-blocks visible Relay quoted authors and covers their quote cards',
  { timeout: 30_000 }, async t => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('https://x.com/home', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `
        <!doctype html>
        <html lang="en">
        <body>
          <ul>
            <li data-index="0" data-key="tweet-2133749882422997384" style="position: absolute; inset-inline: 0px; top: 0px; contain: layout style; transform: translateY(0px);">
              <div role="article" data-href="/thdxr/status/2133749882422997384">
                <article class="flex flex-col gap-1" role="none">
                  <div class="x-middot-group">
                    <div id="outer-author" class="flex items-center gap-1 min-w-0">
                      <span id="outer-name-row" class="max-w-full min-w-0 flex shrink-0 items-center gap-1">
                        <a id="outer-link" href="/thdxr"><div dir="auto">dax</div></a>
                      </span>
                      <span><a tabindex="-1" href="/thdxr"><span dir="ltr">@thdxr</span></a></span>
                    </div>
                  </div>
                  <div data-slot="embedded-tweet-frame" id="quote-frame" role="link" tabindex="0" class="embedded-tweet" data-href="/jaynitx/status/2133623052068147344">
                    <a aria-hidden="true" href="/jaynitx/status/2133623052068147344" tabindex="-1"></a>
                    <article id="quote-article">
                      <div class="x-middot-group">
                        <div class="flex min-w-0 items-center gap-1">
                          <div class="x-avatar"><img alt="@jaynitx"></div>
                          <div class="flex items-center gap-1 min-w-0">
                            <span id="quote-name-row" class="max-w-full min-w-0 flex shrink-0 items-center gap-1">
                              <div id="quote-name" dir="auto">Jaynit</div>
                            </span>
                            <span><span dir="ltr">@jaynitx</span></span>
                          </div>
                        </div>
                      </div>
                      <div dir="auto">Quoted body text</div>
                    </article>
                  </div>
                </article>
              </div>
            </li>
          </ul>
        </body>
        </html>
      `
    }));
    await page.route('https://api.x.com/1.1/blocks/create.json', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: {
        'access-control-allow-origin': 'https://x.com',
        'access-control-allow-credentials': 'true'
      },
      body: JSON.stringify({ id_str: '1871582672121954304' })
    }));
    await page.goto('https://x.com/home');
    await page.evaluate(() => {
      document.cookie = 'twid=u%3D1; path=/';
      document.cookie = 'ct0=test-csrf-token; path=/';
      const records = new Map([
        ['VXNlcjoyODcwMTAyODYx', {
          __id: 'VXNlcjoyODcwMTAyODYx',
          __typename: 'User',
          rest_id: '2870102861',
          core: { __ref: 'client:VXNlcjoyODcwMTAyODYx:core' }
        }],
        ['client:VXNlcjoyODcwMTAyODYx:core', {
          __id: 'client:VXNlcjoyODcwMTAyODYx:core',
          screen_name: 'thdxr'
        }],
        ['VXNlcjoxODcxNTgyNjcyMTIxOTU0MzA0', {
          __id: 'VXNlcjoxODcxNTgyNjcyMTIxOTU0MzA0',
          __typename: 'User',
          rest_id: '1871582672121954304',
          core: { __ref: 'client:VXNlcjoxODcxNTgyNjcyMTIxOTU0MzA0:core' }
        }],
        ['client:VXNlcjoxODcxNTgyNjcyMTIxOTU0MzA0:core', {
          __id: 'client:VXNlcjoxODcxNTgyNjcyMTIxOTU0MzA0:core',
          screen_name: 'jaynitx'
        }],
        ['VHdlZXQ6MjEzMzc0OTg4MjQyMjk5NzM4NA==', {
          __id: 'VHdlZXQ6MjEzMzc0OTg4MjQyMjk5NzM4NA==',
          __typename: 'Tweet',
          quoted_tweet_results: { __ref: 'TweetResults:2133623052068147344' }
        }],
        ['TweetResults:2133623052068147344', {
          __id: 'TweetResults:2133623052068147344',
          __typename: 'TweetResults',
          result: { __ref: 'VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==' }
        }],
        ['VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==', {
          __id: 'VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==',
          __typename: 'Tweet',
          core: { __ref: 'client:VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==:core' }
        }],
        ['client:VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==:core', {
          __id: 'client:VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==:core',
          user_results: { __ref: 'client:VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==:user_results' }
        }],
        ['client:VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==:user_results', {
          __id: 'client:VHdlZXQ6MjEzMzYyMzA1MjA2ODE0NzM0NA==:user_results',
          result: { __ref: 'VXNlcjoxODcxNTgyNjcyMTIxOTU0MzA0' }
        }]
      ]);
      function proxy(id) {
        const data = records.get(id);
        if (!data) return undefined;
        return {
          __id: id,
          getType: () => data.__typename,
          getValue: k => data[k],
          setValue: (v, k) => { data[k] = v; },
          getLinkedRecord: k => data[k]?.__ref ? proxy(data[k].__ref) : undefined,
          setLinkedRecord: (rec, k) => { data[k] = { __ref: rec.__id }; },
          setLinkedRecords: (list, k) => { data[k] = { __refs: list.map(rec => rec.__id) }; }
        };
      }
      const quoteArticle = document.querySelector('#quote-article');
      function renderQuoteFromStore() {
        const frame = document.querySelector('#quote-frame');
        const resRef = records.get('TweetResults:2133623052068147344')?.result?.__ref;
        const res = resRef ? records.get(resRef) : null;
        const intRef = res?.__typename === 'TweetWithVisibilityResults' ? res.tweet_interstitial?.__ref : null;
        const interstitial = intRef ? records.get(intRef) : null;
        if (interstitial && interstitial.is_revealed !== true) {
          const text = records.get(interstitial.text?.__ref)?.text || '';
          frame.querySelector('#quote-article')?.remove();
          const cover = document.createElement('div');
          cover.id = 'quote-cover';
          cover.innerHTML = `<span>${text}</span><button id="reveal-quote" type="button">View</button>`;
          cover.querySelector('#reveal-quote').addEventListener('click', () => {
            interstitial.is_revealed = true;
            renderQuoteFromStore();
          });
          frame.append(cover);
        } else {
          frame.querySelector('#quote-cover')?.remove();
          if (!frame.querySelector('#quote-article')) frame.append(quoteArticle);
        }
      }
      const env = {
        getStore: () => ({
          getSource: () => ({
            get: id => records.get(id),
            getRecordIDs: () => [...records.keys()]
          })
        }),
        commitUpdate(updater) {
          updater({
            get: id => proxy(id),
            create: (id, typename) => {
              records.set(id, { __id: id, __typename: typename });
              return proxy(id);
            }
          });
          renderQuoteFromStore();
        }
      };
      window.__relayRecords = records;
      window.wrappedJSObject = window;
      const sharedParent = {
        memoizedProps: { value: { viewerId: '1', isLoggedIn: true, viewer: { userId: '1' } } },
        return: {
          memoizedProps: { environment: env },
          return: { memoizedProps: { router: { options: { context: { relayEnvironment: env, isAuthenticated: true, viewerId: '1' } } } } }
        }
      };
      const outerLink = document.querySelector('#outer-link');
      outerLink.wrappedJSObject = outerLink;
      outerLink['__reactFiber$test'] = {
        memoizedProps: { user: { rest_id: '2870102861', __id: 'VXNlcjoyODcwMTAyODYx' } },
        return: sharedParent
      };
      const quoteName = document.querySelector('#quote-name');
      quoteName.wrappedJSObject = quoteName;
      quoteName['__reactFiber$test'] = {
        memoizedProps: { user: { rest_id: '1871582672121954304', __id: 'VXNlcjoxODcxNTgyNjcyMTIxOTU0MzA0' } },
        return: sharedParent
      };
      window.lookupCalls = [];
      window.browser = {
        storage: {
          local: { async get(defaults) { return { ...defaults, autoBlockSouthAsia: true }; } },
          onChanged: { addListener() {} }
        },
        runtime: {
          async sendMessage(message) {
            window.lookupCalls.push(message);
            if (message.username === 'thdxr') {
              return { success: true, country: 'United States', source: 'United States App Store', accurate: true, createdCountryAccurate: true };
            }
            return { success: true, country: 'South Asia', source: 'South Asia App Store', accurate: true, createdCountryAccurate: true };
          }
        }
      };
    });
    const blockRequests = [];
    page.on('request', req => {
      if (req.url() === 'https://api.x.com/1.1/blocks/create.json' && req.method() === 'POST') {
        blockRequests.push(req.postData());
      }
    });
    await page.addStyleTag({ path: path.join(__dirname, 'content.css') });
    await page.addScriptTag({ path: path.join(__dirname, 'content.js') });

    await page.locator('#quote-cover').waitFor();
    assert.deepEqual(blockRequests, ['user_id=1871582672121954304']);
    assert.equal(await page.locator('#quote-cover span').textContent(), 'This post is from an account you blocked.');
    assert.equal(await page.locator('#outer-name-row > [data-x-account-flag]').textContent(), '🇺🇸 USA');
    assert.equal(await page.locator('#quote-frame [data-x-account-flag]').count(), 0);
    assert.equal(await page.locator('li[data-index="0"]').isVisible(), true);

    // Revealing the covered quote keeps it visible and does not issue a duplicate block.
    await page.locator('#reveal-quote').click();
    await page.locator('#quote-name-row > [data-x-account-flag]').waitFor();
    assert.equal(await page.locator('#quote-name-row > [data-x-account-flag]').textContent(), 'S Asia');
    await page.waitForTimeout(200);
    assert.deepEqual(blockRequests, ['user_id=1871582672121954304']);
  });
