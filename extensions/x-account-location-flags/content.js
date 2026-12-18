// Annotate handles in the X interface. Network requests run only in background.js.
(() => {
  'use strict';

  const USER_SELECTOR = '[data-testid="User-Name"], [data-testid="UserName"], ' +
    '[data-testid="UserCell"], [data-testid="UserDescription"]';
  // Compact nested quotes omit the frame slot but still own a status URL.
  const QUOTE_SELECTOR = ':is([data-slot="embedded-tweet-frame"], .embedded-tweet[role="link"])';
  // X assigns its font to the name elements, not always their parent row.
  // Our sibling chips must not inherit Firefox's default serif font.
  const CHIP_FONT_FAMILY = 'TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  const MAX_IN_FLIGHT = 4;
  const MAX_QUEUE = 150;
  const LOOKUP_FAILURE_TTL = 30000;
  const LOCATION_TTL = 30 * 60 * 1000;
  const entries = new Map();
  const idEntries = new Map();
  const queued = new Set();
  const urgent = new Set();
  const inFlight = new Set();
  const queue = [];
  // Track decorated rows so detached or reused rows lose our CSS marker.
  const headerRows = new Set();
  const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
  // ISO 3166-1 alpha-2 -> alpha-3 (iso-codes project). Limit country
  // lookups to assigned ISO codes: CLDR also names non-country regions.
  const countryCodes = new Map(([
    'ADAND AEARE AFAFG AGATG AIAIA ALALB AMARM AOAGO AQATA ARARG ASASM ATAUT AUAUS AWABW',
    'AXALA AZAZE BABIH BBBRB BDBGD BEBEL BFBFA BGBGR BHBHR BIBDI BJBEN BLBLM BMBMU BNBRN',
    'BOBOL BQBES BRBRA BSBHS BTBTN BVBVT BWBWA BYBLR BZBLZ CACAN CCCCK CDCOD CFCAF CGCOG',
    'CHCHE CICIV CKCOK CLCHL CMCMR CNCHN COCOL CRCRI CUCUB CVCPV CWCUW CXCXR CYCYP CZCZE',
    'DEDEU DJDJI DKDNK DMDMA DODOM DZDZA ECECU EEEST EGEGY EHESH ERERI ESESP ETETH FIFIN',
    'FJFJI FKFLK FMFSM FOFRO FRFRA GAGAB GBGBR GDGRD GEGEO GFGUF GGGGY GHGHA GIGIB GLGRL',
    'GMGMB GNGIN GPGLP GQGNQ GRGRC GSSGS GTGTM GUGUM GWGNB GYGUY HKHKG HMHMD HNHND HRHRV',
    'HTHTI HUHUN IDIDN IEIRL ILISR IMIMN ININD IOIOT IQIRQ IRIRN ISISL ITITA JEJEY JMJAM',
    'JOJOR JPJPN KEKEN KGKGZ KHKHM KIKIR KMCOM KNKNA KPPRK KRKOR KWKWT KYCYM KZKAZ LALAO',
    'LBLBN LCLCA LILIE LKLKA LRLBR LSLSO LTLTU LULUX LVLVA LYLBY MAMAR MCMCO MDMDA MEMNE',
    'MFMAF MGMDG MHMHL MKMKD MLMLI MMMMR MNMNG MOMAC MPMNP MQMTQ MRMRT MSMSR MTMLT MUMUS',
    'MVMDV MWMWI MXMEX MYMYS MZMOZ NANAM NCNCL NENER NFNFK NGNGA NINIC NLNLD NONOR NPNPL',
    'NRNRU NUNIU NZNZL OMOMN PAPAN PEPER PFPYF PGPNG PHPHL PKPAK PLPOL PMSPM PNPCN PRPRI',
    'PSPSE PTPRT PWPLW PYPRY QAQAT REREU ROROU RSSRB RURUS RWRWA SASAU SBSLB SCSYC SDSDN',
    'SESWE SGSGP SHSHN SISVN SJSJM SKSVK SLSLE SMSMR SNSEN SOSOM SRSUR SSSSD STSTP SVSLV',
    'SXSXM SYSYR SZSWZ TCTCA TDTCD TFATF TGTGO THTHA TJTJK TKTKL TLTLS TMTKM TNTUN TOTON',
    'TRTUR TTTTO TVTUV TWTWN TZTZA UAUKR UGUGA UMUMI USUSA UYURY UZUZB VAVAT VCVCT VEVEN',
    'VGVGB VIVIR VNVNM VUVUT WFWLF WSWSM YEYEM YTMYT ZAZAF ZMZMB ZWZWE'
  ].join(' ').split(' ')).map(item => [item.slice(0, 2), item.slice(2)]));
  // CLDR's display names often differ from ISO or X's labels. Normalize
  // purely typographic differences once, retaining distinct country/region
  // identifiers and leaving unknown locations untouched.
  function locationKey(value) {
    return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
      .replace(/[\u2018\u2019\u02bc]/g, "'")
      .replace(/&/g, ' and ')
      .replace(/\bst\.\s/g, 'saint ')
      .replace(/\s+/g, ' ').trim();
  }

  const countries = new Map();
  for (const [code, alpha3] of countryCodes) {
    countries.set(locationKey(code), code);
    countries.set(locationKey(alpha3), code);
    countries.set(locationKey(regionNames.of(code)), code);
  }
  // ISO 3166-1 English names and common X labels that differ from CLDR.
  // Keep the non-typographic variants explicit: never guess a country for
  // an unknown location or a broader geographical region.
  for (const [name, code] of Object.entries({
    'united states of america': 'US', 'uk': 'GB', 'korea': 'KR',
    'south korea': 'KR', 'north korea': 'KP', 'republic of korea': 'KR',
    'czech republic': 'CZ', 'turkey': 'TR', 'ivory coast': 'CI',
    'democratic republic of the congo': 'CD', 'dr congo': 'CD',
    'republic of the congo': 'CG', 'vatican city': 'VA',
    'palestine': 'PS', 'hong kong': 'HK', 'macao': 'MO', 'macau': 'MO',
    'viet nam': 'VN', 'bosnia and herzegovina': 'BA',
    'bonaire, sint eustatius and saba': 'BQ', 'bonaire': 'BQ',
    'bolivia, plurinational state of': 'BO', 'brunei darussalam': 'BN',
    'congo, the democratic republic of the': 'CD', 'congo': 'CG',
    'cabo verde': 'CV', 'falkland islands (malvinas)': 'FK',
    'micronesia, federated states of': 'FM',
    'heard island and mcdonald islands': 'HM',
    'iran, islamic republic of': 'IR', 'korea, republic of': 'KR',
    "lao people's democratic republic": 'LA',
    'saint martin (french part)': 'MF', 'moldova, republic of': 'MD',
    'myanmar': 'MM', 'pitcairn': 'PN',
    "korea, democratic people's republic of": 'KP',
    'palestine, state of': 'PS', 'russian federation': 'RU',
    'south georgia and the south sandwich islands': 'GS',
    'saint helena, ascension and tristan da cunha': 'SH',
    'sint maarten (dutch part)': 'SX', 'syrian arab republic': 'SY',
    'taiwan, province of china': 'TW',
    'tanzania, united republic of': 'TZ',
    'united states minor outlying islands': 'UM',
    'holy see (vatican city state)': 'VA',
    'saint vincent and the grenadines': 'VC',
    'venezuela, bolivarian republic of': 'VE',
    'virgin islands, british': 'VG', 'virgin islands, u.s.': 'VI',
    // Short and historical labels observed or documented for X locations.
    'macedonia': 'MK', 'east timor': 'TL', 'swaziland': 'SZ',
    'burma': 'MM', 'holy see': 'VA',
    'great britain': 'GB',
    'united kingdom of great britain and northern ireland': 'GB',
    'uae': 'AE', 'republic of moldova': 'MD',
    'federated states of micronesia': 'FM',
    'bosnia': 'BA', 'britain': 'GB', 'svalbard': 'SJ',
    'us virgin islands': 'VI', 'united states virgin islands': 'VI',
    'congo-brazzaville': 'CG', 'congo-kinshasa': 'CD',
    "democratic people's republic of korea": 'KP',
    'micronesia (federated states of)': 'FM',
    'united republic of tanzania': 'TZ', 'state of palestine': 'PS',
    'svalbard and jan mayen islands': 'SJ',
    'wallis and futuna islands': 'WF', 'naoero': 'NR',
    'bolivia (plurinational state of)': 'BO',
    'iran (islamic republic of)': 'IR',
    'netherlands (kingdom of the)': 'NL',
    'venezuela (bolivarian republic of)': 'VE',
    'china, hong kong special administrative region': 'HK',
    'china, macao special administrative region': 'MO',
    // CLDR alternative territory names (short, variant and Chagos forms).
    'cocos islands': 'CC', 'congo (drc)': 'CD',
    'congo (republic)': 'CG',
    'falkland islands (islas malvinas)': 'FK',
    'chagos archipelago': 'IO', 'aotearoa new zealand': 'NZ'
  })) countries.set(locationKey(name), code);

  // CLDR territory-containment region identifiers (including groupings).
  // Intl.DisplayNames provides the CLDR English names, not a second
  // manually maintained region-name table.
  const regionCodes = new Map();
  for (const code of ('001 002 003 005 009 011 013 014 015 017 018 019 ' +
    '021 029 030 034 035 039 053 054 057 061 142 143 145 150 ' +
    '151 154 155 202 419 EU EZ QO UN').split(' ')) {
    const name = regionNames.of(code);
    if (name !== code) regionCodes.set(locationKey(name), code);
    regionCodes.set(locationKey(code), code);
  }
  // Common region spellings from X differ from CLDR's formal names.
  for (const [name, code] of Object.entries({
    'east asia': '030', 'southeast asia': '035', 'south east asia': '035',
    'south-eastern asia': '035',
    'south asia': '034', 'west asia': '145', 'central asia': '143',
    'north america': '021', 'south america': '005',
    'east africa': '014', 'west africa': '011', 'north africa': '015',
    'central africa': '017',
    'north europe': '154', 'south europe': '039',
    'east europe': '151', 'west europe': '155',
    'latin america and the caribbean': '419'
  })) regionCodes.set(locationKey(name), code);
  // Only presentation abbreviations are curated; identification uses CLDR.
  const regionAbbreviations = {
    '005': 'S America', '011': 'W Africa', '013': 'C America',
    '014': 'E Africa', '015': 'N Africa', '017': 'C Africa',
    '018': 'S Africa', '021': 'N America', '030': 'E Asia',
    '034': 'S Asia', '035': 'SE Asia', '039': 'S Europe',
    '143': 'C Asia', '145': 'W Asia', '151': 'E Europe',
    '154': 'N Europe', '155': 'W Europe', '202': 'SSA',
    '419': 'LATAM'
  };
  const otherAbbreviations = { 'middle east': 'M East', 'central europe': 'C Europe' };
  // UN M49 Southern Asia (034); match resolved ISO codes so CLDR names,
  // country aliases and alpha-2/alpha-3 identifiers receive the same colour.
  const southAsianCountries = new Set([
    'AF', 'BD', 'BT', 'IN', 'IR', 'MV', 'NP', 'PK', 'LK'
  ]);
  const SOUTH_ASIA_BACKGROUND = '#fca5a5'; // Tailwind red-300
  const SOUTH_ASIA_TEXT = '#7f1d1d'; // Tailwind red-900
  const UNCERTAIN_BACKGROUND = '#fcd34d'; // Tailwind amber-300
  const X_WEB_BEARER = 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
  const HYDRATION_RETRY_MS = 300;
  const MAX_HYDRATION_RETRIES = 10;

  let scanTimer = null;
  let retryTimer = null;
  let retryAt = 0;
  let blockRetryTimer = null;
  let blockRetryAt = 0;
  let hydrationTimer = null;
  let hydrationRetries = 0;
  let xRequire;
  let usersModule;
  const blockChecks = new Map();
  const blockedRows = new Map();
  const SETTING_DEFAULTS = {
    autoBlockSouthAsia: false, autoBlockUncertain: true, autoBlockNameSymbols: false,
    highlightUncertain: false
  };
  // Null until loaded from storage; an auto-block decision needs the user's
  // actual settings, never the defaults.
  let settings = null;

  function placeLabel(location) {
    const key = locationKey(location);
    const code = countries.get(key);
    if (code) return countryCodes.get(code);
    const region = regionCodes.get(key);
    if (region) return regionAbbreviations[region] || regionNames.of(region);
    return otherAbbreviations[key] || location;
  }

  function locationLabel(location) {
    if (!location) return '';
    const code = countries.get(locationKey(location));
    const flag = code ? String.fromCodePoint(...[...code].map(c => 127397 + c.charCodeAt(0))) + ' ' : '';
    return flag + placeLabel(location);
  }

  // X reports sources such as "Japan App Store", "United States Android App",
  // "East Asia App Store" and "Web". Keep only the place, or the whole
  // source when it names no place.
  function sourcePlace(source) {
    return source.replace(/\s+(?:App Store|Android App|Google Play(?: Store)?)$/i, '');
  }

  function isSouthAsianLocation(location) {
    const key = locationKey(location);
    return southAsianCountries.has(countries.get(key)) || regionCodes.get(key) === '034';
  }

  function mentionText(link) {
    // Ignore location chips injected into profile links when matching @handles.
    return (link.childNodes ? [...link.childNodes]
      .filter(node => node.dataset?.xAccountFlag !== 'true')
      .map(node => node.textContent).join('') : link.textContent).trim();
  }

  function hasEmojiNameImage(node) {
    // X replaces emoji in display names with img elements. An arbitrary image
    // in an avatar or affiliation is not evidence of a display name.
    return [...(node.querySelectorAll?.('img[alt]') || [])]
      .some(img => /(?:[\p{Extended_Pictographic}\p{Regional_Indicator}]|[0-9#*]\uFE0F?\u20E3)/u
        .test(img.getAttribute('alt') || '') &&
        !/\p{L}/u.test(img.getAttribute('alt') || ''));
  }

  function hasDisplayName(node) {
    const text = node.textContent.trim();
    return Boolean(text) || hasEmojiNameImage(node);
  }

  function hasBlockNameSymbol(link) {
    const name = link.querySelector?.('div[dir="ltr"]') || link;
    // ⚧ is also the final code point in the transgender flag emoji.
    return /⚧/u.test(name.textContent || '') ||
      [...(name.querySelectorAll?.('img[alt]') || [])]
        .some(img => /⚧/u.test(img.getAttribute('alt') || ''));
  }

  function isNameCandidate(node) {
    // These decorations can themselves contain an emoji; that alone does not
    // make them the account display name. Inspect ancestors as well as the
    // image, since X often wraps avatar and affiliation artwork in div[dir=ltr].
    if (node.closest?.('[data-testid*="Avatar" i], [data-testid*="Affiliation" i], ' +
      '[class*="avatar" i], [class*="affiliation" i], [id*="avatar" i], [id*="affiliation" i]')) {
      return false;
    }
    // An affiliate badge inside the name link is a nested link with the
    // affiliate's profile image; only a direct profile image marks an avatar.
    if ([...(node.querySelectorAll?.('img[src*="/profile_images/"]') || [])]
      .some(img => img.parentElement?.closest('[role="link"]') === node.closest?.('[role="link"]'))) {
      return false;
    }
    return hasDisplayName(node);
  }

  function styleHeaderRow(row) {
    headerRows.add(row);
    // CSS controls the temporary layout without overwriting X's inline styles.
    row.setAttribute?.('data-x-account-flag-header', 'true');
  }

  function restoreHeaderRow(row) {
    if (!headerRows.has(row)) return;
    row.removeAttribute?.('data-x-account-flag-header');
    headerRows.delete(row);
  }

  function restoreUnusedHeaderRows() {
    for (const row of headerRows) {
      // X virtualizes timeline items by detaching entire rows. Their chips
      // remain children of the detached node, but must not keep the row alive
      // through this Map after the next mutation-driven scan.
      if (row.isConnected === false ||
        ![...(row.children || [])].some(child => child.dataset?.xAccountFlag === 'true')) {
        restoreHeaderRow(row);
      }
    }
  }

  function findHandles(root = document) {
    const containers = [];
    if (root.matches?.(USER_SELECTOR)) containers.push(root);
    containers.push(...root.querySelectorAll(USER_SELECTOR));
    const found = [];
    const seen = new Set();
    for (const container of containers) {
      const type = container.getAttribute?.('data-testid');
      // UserCell also contains bio links. Only decorate the account header,
      // identified by a display-name link AND its matching @handle link.
      const links = [...container.querySelectorAll('a[href]')];
      const handles = new Map();
      for (const [index, link] of links.entries()) {
        if (link.getAttribute('tabindex') !== '-1') continue;
        const value = link.textContent.trim();
        const path = link.getAttribute('href');
        if (!path || !/^@[a-zA-Z0-9_]{1,15}$/.test(value)) continue;
        if (path.toLowerCase() === '/' + value.slice(1).toLowerCase()) {
          const username = value.slice(1).toLowerCase();
          if (!handles.has(username)) handles.set(username, index);
        }
      }
      let foundHeader = false;
      // Prefer the link nearest the @handle, not an earlier avatar link.
      for (let i = links.length - 1; i >= 0; i--) {
        const link = links[i];
        if (link.getAttribute('tabindex') === '-1') continue;
        if (link.closest?.('[data-testid="Tweet-User-Avatar"], [data-testid^="UserAvatar-Container-"]')) continue;
        const path = link.getAttribute('href');
        const match = /^\/([a-zA-Z0-9_]{1,15})\/?$/.exec(path || '');
        if (!match || !handles.has(match[1].toLowerCase())) continue;
        // Bio links appear after the account's handle in a UserCell.
        if (i >= handles.get(match[1].toLowerCase())) continue;
        // The display-name link is distinct from the handle and avatar links.
        if (!isNameCandidate(link)) continue;
        if (seen.has(link)) continue;
        seen.add(link);
        found.push({ link, username: match[1].toLowerCase(), placement: 'header' });
        foundHeader = true;
        break;
      }
      // Quoted posts and profile headers can have non-link display names and
      // a tabindex=-1 handle wrapper, unlike regular tweet headers.
      if (!foundHeader && type !== 'UserCell' && type !== 'UserDescription') {
        const handle = [...container.querySelectorAll('[tabindex="-1"]')]
          .map(node => /^@([a-zA-Z0-9_]{1,15})$/.exec(node.textContent.trim()))
          .find(Boolean);
        if (handle) {
          const nameNodes = [...container.querySelectorAll('div[dir="ltr"]')];
          const handleIndex = nameNodes.findIndex(node =>
            node.closest?.('[tabindex="-1"]'));
          const candidates = handleIndex < 0 ? nameNodes : nameNodes.slice(0, handleIndex);
          // The display name comes before affiliation and other metadata.
          // If React removes an account link's href while recycling a row,
          // descendants inside that link must not become a second name match.
          const username = handle[1].toLowerCase();
          const names = candidates.flatMap((node, index) => {
            if (node.closest?.('[tabindex="-1"]')) return [];
            const anchor = node.closest?.('a');
            if (anchor && (anchor.getAttribute('href') || '').toLowerCase()
              .replace(/\/$/, '') !== '/' + username) return [];
            const link = anchor || node;
            return isNameCandidate(link) ? [{ link, node, index }] : [];
          });
          let name = names[0];
          // An emoji-only name and an unrelated emoji followed by a text name
          // look identical without an account link. Prefer the linked candidate
          // when there is exactly one; never guess between unlinked siblings.
          if (name && !name.node.textContent.trim() &&
            names[1]?.index === name.index + 1 && names[1].node.textContent.trim()) {
            const linked = names.filter(candidate => candidate.link !== candidate.node);
            name = linked.length === 1 ? linked[0] : null;
          }
          if (name && !seen.has(name.link)) {
            seen.add(name.link);
            found.push({ link: name.link, username, placement: 'header' });
          }
        }
      }
      // UserCell biographies and profile descriptions contain @mentions with
      // their own locations, separate from the displayed account identity.
      if (type === 'UserCell' || type === 'UserDescription') {
        const bioLinks = type === 'UserCell'
          ? container.querySelectorAll('div[dir="auto"] a[href]') : links;
        for (const link of bioLinks) {
          const path = link.getAttribute('href') || '';
          const match = /^\/([a-zA-Z0-9_]{1,15})\/?$/.exec(path);
          if (!match || mentionText(link).toLowerCase() !== '@' + match[1].toLowerCase()) continue;
          if (seen.has(link)) continue;
          seen.add(link);
          found.push({ link, username: match[1].toLowerCase(),
            placement: type === 'UserDescription' ? 'profile-mention' : 'mention' });
        }
      }
    }
    // X's Relay web app and public pages render name and handle as adjacent
    // links to the same profile, without the legacy data-testid containers.
    // Match only within their small shared row: a handle alone (e.g. a
    // biography mention) or a profile avatar must never be mistaken for a
    // display name.
    for (const handleLink of root.querySelectorAll('a[href]')) {
      if (handleLink.closest(USER_SELECTOR)) continue;
      const path = handleLink.getAttribute('href') || '';
      const match = /^\/([a-zA-Z0-9_]{1,15})\/?$/.exec(path);
      if (!match) continue;
      const username = match[1].toLowerCase();
      if (mentionText(handleLink).toLowerCase() !== '@' + username) continue;
      const row = handleLink.parentElement?.parentElement;
      if (!row || row === document.body) continue;
      const links = [...row.querySelectorAll('a[href]')];
      const index = links.indexOf(handleLink);
      const name = links.slice(0, index).reverse().find(link =>
        link.getAttribute('href')?.toLowerCase().replace(/\/$/, '') === '/' + username &&
        !link.querySelector('.x-avatar, [data-testid="Tweet-User-Avatar"], img[src*="/profile_images/"]') &&
        hasDisplayName(link));
      if (!name || seen.has(name)) continue;
      seen.add(name);
      found.push({ link: name, username, placement: 'header' });
    }
    // Relay quote cards render both author fields as plain text. Require the
    // visible handle to agree with the card URL while X recycles timeline rows.
    for (const handle of root.querySelectorAll(QUOTE_SELECTOR + ' .x-middot-group span > span[dir="ltr"]')) {
      const frame = handle.closest(QUOTE_SELECTOR);
      const match = /^\/([a-zA-Z0-9_]{1,15})\/status\/\d+\/?$/.exec(frame.dataset.href || '');
      if (!match) continue;
      const username = match[1].toLowerCase();
      if (handle.textContent.trim().toLowerCase() !== '@' + username) continue;
      const name = handle.parentElement.previousElementSibling?.querySelector(':scope > div[dir="auto"]');
      if (!name || seen.has(name) || !isNameCandidate(name)) continue;
      seen.add(name);
      found.push({ link: name, username, placement: 'header' });
    }
    // In the public profile header, the h1's wrapper is followed by the
    // plain-text @handle span. A timeline heading can also share an ancestor
    // with a matching handle in the first post.
    const profile = /^\/([a-zA-Z0-9_]{1,15})(?:\/(?:with_replies|media|likes|highlights|articles))?\/?$/
      .exec(location.pathname);
    if (profile) {
      const username = profile[1].toLowerCase();
      for (const name of root.querySelectorAll('h1')) {
        if (name.closest(USER_SELECTOR) || seen.has(name) || !hasDisplayName(name)) continue;
        const handle = name.parentElement?.nextElementSibling;
        if (!handle?.matches('span') || handle.textContent.trim().toLowerCase() !== '@' + username) continue;
        seen.add(name);
        found.push({ link: name, username, placement: 'header' });
      }
    }
    return found;
  }

  function visible(link) {
    const rect = link.getBoundingClientRect();
    const height = window.innerHeight || document.documentElement.clientHeight;
    const width = window.innerWidth || document.documentElement.clientWidth;
    return rect.bottom > 0 && rect.top < height && rect.right > 0 && rect.left < width;
  }

  function getXUsersModule() {
    if (usersModule) return usersModule;
    const page = window.wrappedJSObject;
    const chunks = page?.webpackChunk_twitter_responsive_web;
    if (!chunks) return null;
    // Use X's native action so its request gets the current session and
    // transaction headers and updates the same state as the Block menu.
    if (!xRequire) {
      chunks.push(cloneInto([['x-account-location-flags'], {}, require => {
        xRequire = require.wrappedJSObject || require;
      }], page, { cloneFunctions: true }));
    }
    const match = Object.entries(xRequire?.m || {}).find(([, factory]) => {
      const source = Function.prototype.toString.call(factory);
      return source.includes('ACTION_BLOCK') && source.includes('selectViewerUser:');
    });
    if (!match) return null;
    usersModule = Object.values(xRequire(match[0])).find(module =>
      typeof module?.block === 'function' && typeof module.select === 'function' &&
      typeof module.selectViewerUser === 'function');
    return usersModule;
  }

  function renderedAccount(link, username) {
    try {
      const node = link.wrappedJSObject;
      if (!node) return null;
      const key = Object.keys(node).find(key => key.startsWith('__reactFiber$'));
      let fiber = node[key];
      let root = fiber;
      while (root?.return) root = root.return;
      // React can retain the original DOM pointer after reusing a row.
      if (root?.stateNode?.current && root.stateNode.current !== root) fiber = fiber.alternate;
      let userId;
      let relayUser = null;
      let relayEnv = null;
      let viewerContext = null;
      let routerContext = null;
      for (; fiber; fiber = fiber.return) {
        const props = fiber.memoizedProps;
        // X's legacy tweet names carry userData, while list rows carry the
        // same fields directly on their UserCell component.
        const account = props?.userData || (props?.testID === 'UserCell' ? props : null);
        if (!userId && account?.screenName?.toLowerCase() === username &&
            typeof account.userId === 'string' && /^[0-9]+$/.test(account.userId)) {
          userId = account.userId;
        }
        const store = props?.value?.store;
        if (typeof store?.dispatch === 'function' && typeof store.getState === 'function') {
          return userId ? { kind: 'legacy', store, userId } : null;
        }
        const user = props?.user;
        if (!relayUser && user && typeof user === 'object' &&
            (typeof user.__id === 'string' || typeof user.rest_id === 'string')) {
          relayUser = user;
        }
        const value = props?.value;
        if (!viewerContext && value && typeof value === 'object' &&
            typeof value.isLoggedIn === 'boolean' && 'viewerId' in value && 'viewer' in value) {
          viewerContext = value;
        }
        const ctx = props?.router?.options?.context;
        if (!routerContext && ctx && typeof ctx === 'object' &&
            ('relayEnvironment' in ctx || 'isAuthenticated' in ctx || 'viewerId' in ctx)) {
          routerContext = ctx;
        }
        const env = props?.environment || value?.environment || ctx?.relayEnvironment;
        if (!relayEnv && typeof env?.getStore === 'function') relayEnv = env;
      }
      if (!relayEnv || !relayUser) return null;
      const source = relayEnv.getStore()?.getSource?.();
      const recordId = typeof relayUser.__id === 'string' ? relayUser.__id : null;
      const record = recordId ? source?.get?.(recordId) : null;
      const restId = typeof record?.rest_id === 'string' ? record.rest_id :
        typeof relayUser.rest_id === 'string' ? relayUser.rest_id : null;
      if (!restId || !/^[0-9]+$/.test(restId)) return null;
      const coreRef = record?.core?.__ref;
      const core = coreRef ? source?.get?.(coreRef) : null;
      const screenName = core?.screen_name || relayUser.core?.screen_name ||
        record?.legacy?.screen_name;
      if (typeof screenName !== 'string' || screenName.toLowerCase() !== username) return null;
      return {
        kind: 'relay',
        env: relayEnv,
        userId: restId,
        recordId,
        viewerContext,
        routerContext
      };
    } catch (_) {
      return null;
    }
  }

  function sessionViewerId() {
    // X itself checks twid for session changes from other tabs.
    const cookie = document.cookie.match(/(?:^|;\s*)twid=([^;]*)/)?.[1];
    return cookie?.match(/^u(?:%3D|=)([0-9]+)$/i)?.[1];
  }

  function sessionCsrfToken() {
    const cookie = document.cookie.match(/(?:^|;\s*)ct0=([^;]*)/)?.[1];
    if (!cookie) return null;
    try { return decodeURIComponent(cookie); } catch (_) { return cookie; }
  }

  function accountDelegationId(account) {
    const id = account.routerContext?.accountContext?.delegation?.accountId;
    return typeof id === 'string' && /^[0-9]+$/.test(id) ? id : null;
  }

  function relayViewerId(account) {
    const viewer = account.viewerContext;
    if (viewer) {
      if (!viewer.isLoggedIn) return null;
      return typeof viewer.viewerId === 'string' ? viewer.viewerId :
        typeof viewer.viewer?.userId === 'string' ? viewer.viewer.userId : null;
    }
    const router = account.routerContext;
    return router?.isAuthenticated && typeof router.viewerId === 'string'
      ? router.viewerId : null;
  }

  function isAccountBlocking(account, users) {
    if (account.kind === 'legacy') {
      return users?.select(account.store.getState(), account.userId)?.blocking === true;
    }
    const source = account.env.getStore?.()?.getSource?.();
    const record = account.recordId ? source?.get?.(account.recordId) : null;
    const relRef = record?.relationship_perspectives?.__ref;
    const rel = relRef ? source?.get?.(relRef) : null;
    return rel?.blocking === true;
  }

  function isViewerReady(account, viewerId, users) {
    if (account.kind === 'legacy') {
      return users?.selectViewerUser(account.store.getState())?.id_str === viewerId;
    }
    return Boolean(sessionCsrfToken()) && relayViewerId(account) === viewerId;
  }

  function visibleForBlock(link) {
    return document.visibilityState === 'visible' &&
      link.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && visible(link);
  }

  function isConfirmed(entry) {
    return entry.accurate === true && entry.createdCountryAccurate === true;
  }

  // Block South Asian locations. When X has not confirmed the location, a
  // South Asian connection source (e.g. JPN via IND) also counts.
  function qualifiesForBlock(entry) {
    if (!entry || !settings?.autoBlockSouthAsia) return false;
    const uncertain = !isConfirmed(entry);
    if (uncertain && !settings.autoBlockUncertain) return false;
    return Boolean(entry.country && isSouthAsianLocation(entry.country)) ||
      Boolean(entry.accurate !== true && entry.source && isSouthAsianLocation(sourcePlace(entry.source)));
  }

  function currentBlockTarget(account, users, viewerId) {
    if (!(settings?.autoBlockSouthAsia || settings?.autoBlockNameSymbols) ||
        sessionViewerId() !== viewerId) return null;
    if (!isViewerReady(account, viewerId, users) || isAccountBlocking(account, users)) return null;
    const delegationId = accountDelegationId(account);
    if (delegationId === account.userId) return null;
    for (const item of findHandles()) {
      if (item.placement !== 'header' || !visibleForBlock(item.link)) continue;
      const current = renderedAccount(item.link, item.username);
      if (!current || current.kind !== account.kind || current.userId !== account.userId) continue;
      if (account.kind === 'legacy' ? current.store === account.store : current.env === account.env) {
        if (!isViewerReady(current, viewerId, users) || isAccountBlocking(current, users)) return null;
        if (accountDelegationId(current) !== delegationId) return null;
        return { ...item, account: current };
      }
    }
    return null;
  }

  function retryBlockCheck(key) {
    blockChecks.set(key, Date.now() + LOOKUP_FAILURE_TTL);
    setTimeout(scheduleScan, LOOKUP_FAILURE_TTL);
  }

  function delayBlockRetry(until) {
    blockRetryAt = Math.max(blockRetryAt, until);
    if (blockRetryTimer !== null) clearTimeout(blockRetryTimer);
    blockRetryTimer = setTimeout(() => {
      blockRetryTimer = null;
      blockRetryAt = 0;
      scan();
    }, Math.max(1, blockRetryAt - Date.now()));
  }

  function failBlockCheck(key, retryUntil) {
    if (retryUntil > Date.now()) {
      blockChecks.set(key, retryUntil);
      delayBlockRetry(retryUntil);
    } else {
      retryBlockCheck(key);
    }
  }

  function blockRateLimitUntil(response) {
    const retryAfter = response.headers?.get?.('retry-after');
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const duration = Number.isFinite(seconds) && seconds > 0
        ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(duration) && duration > 0) return Date.now() + duration;
    }
    const reset = Number(response.headers?.get?.('x-rate-limit-reset'));
    if (Number.isFinite(reset) && reset * 1000 > Date.now()) return reset * 1000;
    return Date.now() + LOOKUP_FAILURE_TTL;
  }

  function markRelayUserBlocking(env, recordId) {
    if (!recordId || typeof env?.commitUpdate !== 'function') return;
    try {
      const source = env.getStore?.()?.getSource?.();
      const quotedResultsIds = new Set();
      if (typeof source?.getRecordIDs === 'function') {
        for (const id of source.getRecordIDs()) {
          const resultsId = source.get(id)?.quoted_tweet_results?.__ref;
          if (!resultsId || quotedResultsIds.has(resultsId)) continue;
          const resultRef = source.get(resultsId)?.result?.__ref;
          const result = resultRef ? source.get(resultRef) : null;
          if (!result) continue;
          let tweet = null;
          if (result.__typename === 'Tweet') {
            tweet = result;
          } else if (result.__typename === 'TweetWithVisibilityResults' &&
            !result.tweet_interstitial?.__ref) {
            tweet = result.tweet?.__ref ? source.get(result.tweet.__ref) : null;
          }
          if (!tweet) continue;
          const core = tweet.core?.__ref ? source.get(tweet.core.__ref) : null;
          const userResults = core?.user_results?.__ref ? source.get(core.user_results.__ref) : null;
          if (userResults?.result?.__ref === recordId) {
            quotedResultsIds.add(resultsId);
          }
        }
      }
      const page = window.wrappedJSObject;
      const updater = rawStore => {
        const store = rawStore?.wrappedJSObject || rawStore;
        const user = store?.get?.(recordId);
        if (!user) return;
        let rel = user.getLinkedRecord('relationship_perspectives');
        if (!rel) {
          const relId = 'client:' + recordId + ':relationship_perspectives';
          rel = store.get(relId) || store.create(relId, 'UserRelationshipPerspectives');
          user.setLinkedRecord(rel, 'relationship_perspectives');
        }
        const wasFollowing = user.getValue('is_following') === true ||
          rel.getValue('following') === true;
        const wasFollowedBy = rel.getValue('followed_by') === true;
        const counts = user.getLinkedRecord('relationship_counts');
        if (wasFollowing && typeof counts?.getValue?.('followers') === 'number') {
          counts.setValue(Math.max(0, counts.getValue('followers') - 1), 'followers');
        }
        if (wasFollowedBy && typeof counts?.getValue?.('following') === 'number') {
          counts.setValue(Math.max(0, counts.getValue('following') - 1), 'following');
        }
        user.setValue(false, 'is_followed_by');
        user.setValue(false, 'is_following');
        rel.setValue(true, 'blocking');
        rel.setValue(false, 'following');
        rel.setValue(false, 'followed_by');
        // Relay's quotedTweetResult does not subscribe to relationship_perspectives.blocking,
        // so wrap quoted posts by the blocked author in X's native cover interstitial.
        for (const resultsId of quotedResultsIds) {
          const resultsRec = store.get(resultsId);
          const current = resultsRec?.getLinkedRecord('result');
          if (!current) continue;
          const type = current.getType?.();
          if (type !== 'Tweet' && type !== 'TweetWithVisibilityResults') continue;
          if (type === 'TweetWithVisibilityResults' &&
            current.getLinkedRecord('tweet_interstitial')) continue;
          let target = current;
          if (type === 'Tweet') {
            const visId = 'client:' + resultsId + ':blocked_visibility';
            target = store.get(visId) || store.create(visId, 'TweetWithVisibilityResults');
            target.setLinkedRecord(current, 'tweet');
            resultsRec.setLinkedRecord(target, 'result');
          }
          const intId = 'client:' + resultsId + ':blocked_interstitial';
          const interstitial = store.get(intId) || store.create(intId, 'ContextualTweetInterstitial');
          interstitial.setValue(null, 'display_type');
          interstitial.setValue(false, 'is_revealed');
          const textId = intId + ':text';
          const textRec = store.get(textId) || store.create(textId, 'TimelineRichText');
          textRec.setValue('This post is from an account you blocked.', 'text');
          textRec.setLinkedRecords?.(
            page && typeof cloneInto === 'function' ? cloneInto([], page) : [],
            'entities'
          );
          interstitial.setLinkedRecord(textRec, 'text');
          target.setLinkedRecord(interstitial, 'tweet_interstitial');
        }
      };
      const exported = typeof exportFunction === 'function' && page
        ? exportFunction(updater, page) : updater;
      env.commitUpdate(exported);
    } catch (_) {}
  }

  async function executeBlock({ account, username }, users) {
    if (account.kind === 'legacy') {
      await account.store.dispatch(users.block(account.userId));
      return { ok: isAccountBlocking(account, users) };
    }
    const csrf = sessionCsrfToken();
    if (!csrf) return { ok: false };
    const apiOrigin = location.hostname === 'twitter.com' ||
      location.hostname?.endsWith?.('.twitter.com')
      ? 'https://api.twitter.com' : 'https://api.x.com';
    const headers = {
      authorization: X_WEB_BEARER,
      'content-type': 'application/x-www-form-urlencoded',
      'x-csrf-token': csrf,
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'x-twitter-client-language': document.documentElement?.getAttribute?.('lang') || 'en'
    };
    const delegationId = accountDelegationId(account);
    if (delegationId) {
      headers['x-act-as-user-id'] = delegationId;
      headers['x-contributor-version'] = '1';
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 10000) : null;
    try {
      const response = await fetch(apiOrigin + '/1.1/blocks/create.json', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: 'user_id=' + encodeURIComponent(account.userId),
        ...(controller ? { signal: controller.signal } : {})
      });
      if (response.status === 429) {
        return { ok: false, retryAt: blockRateLimitUntil(response) };
      }
      if (!response.ok) return { ok: false };
      const body = await response.json().catch(() => null);
      if (body?.id_str !== account.userId) return { ok: false };
      // Relay removes the author when it replaces a post with a tombstone.
      // Remember matching posts before the store update, never the containing
      // post of a quoted author or a recycled row with a different account ID.
      for (const { link, username: handle, placement } of findHandles()) {
        if (placement !== 'header' || handle !== username || link.closest(QUOTE_SELECTOR)) continue;
        const row = link.closest('article, [role="article"]')?.closest('li[data-index]');
        if (!row) continue;
        const author = renderedAccount(link, username);
        if (author?.env === account.env && author.userId === account.userId) {
          blockedRows.set(row, { index: row.dataset.index, link, href: link.getAttribute('href') });
        }
      }
      markRelayUserBlocking(account.env, account.recordId);
      return { ok: true };
    } finally {
      if (timeout !== null) clearTimeout(timeout);
    }
  }

  async function checkAutoBlock(username, account, rule) {
    let key;
    try {
      const viewerId = sessionViewerId();
      const { userId } = account;
      const actorId = accountDelegationId(account) || viewerId;
      if (!viewerId || viewerId === userId || actorId === userId) return;
      if (Date.now() < blockRetryAt) return;
      key = actorId + ':' + userId + ':' + rule;
      if (blockChecks.get(key) > Date.now()) return;
      const users = account.kind === 'legacy' ? getXUsersModule() : null;
      if (!isViewerReady(account, viewerId, users) || isAccountBlocking(account, users)) return;
      const target = currentBlockTarget(account, users, viewerId);
      if (!target) {
        blockChecks.delete(key);
        scheduleScan();
        return;
      }
      blockChecks.set(key, Date.now() + LOCATION_TTL);
      if (rule === 'name') {
        if (!settings.autoBlockNameSymbols || !hasBlockNameSymbol(target.link)) {
          blockChecks.delete(key);
          return;
        }
        const outcome = await executeBlock(target, users);
        if (!outcome.ok) failBlockCheck(key, outcome.retryAt);
        return;
      }
      if (!settings.autoBlockSouthAsia) return;
      // The handle lookup can be cached for days. Confirm the displayed
      // account's current location by immutable ID before blocking.
      const result = await browser.runtime.sendMessage({ type: 'lookup-id', userId }).catch(() => null);
      if (!result?.success) {
        if (result?.retryAt > Date.now()) {
          blockChecks.set(key, result.retryAt);
          delayRetry(result.retryAt);
        } else {
          retryBlockCheck(key);
        }
        return;
      }
      const current = currentBlockTarget(account, users, viewerId);
      if (!current) {
        blockChecks.delete(key);
        scheduleScan();
        return;
      }
      idEntries.set(userId, { ...result, expires: Date.now() + LOCATION_TTL });
      paintUsername(current.username);
      if (qualifiesForBlock(result)) {
        const outcome = await executeBlock(current, users);
        if (!outcome.ok) failBlockCheck(key, outcome.retryAt);
      }
    } catch (_) {
      if (key) retryBlockCheck(key);
      console.warn('[x-account-location-flags] Could not automatically block @' + username);
    }
  }

  function hasReactFiber(link) {
    try {
      const node = link.wrappedJSObject;
      return Boolean(node && Object.keys(node).some(key => key.startsWith('__reactFiber$')));
    } catch (_) {
      return false;
    }
  }

  function scheduleHydrationRetry() {
    if (hydrationTimer !== null || hydrationRetries >= MAX_HYDRATION_RETRIES) return;
    hydrationRetries++;
    hydrationTimer = setTimeout(() => {
      hydrationTimer = null;
      scan();
    }, HYDRATION_RETRY_MS);
  }

  function paint({ link, username, placement }, entry) {
    // Profile descriptions can contain multiple mentions in one inline span.
    // Place each chip inside its link so it wraps with that mention, without
    // reparenting React's link or changing the surrounding bio layout.
    const profileMention = placement === 'profile-mention';
    const row = profileMention ? link : link.parentElement;
    if (!row) return;
    const existing = [...(row.children || [])].filter(child =>
      child.dataset?.xAccountFlag === 'true');
    let badge = existing.find(child => child.dataset.xAccountHandle === username);
    for (const old of existing) if (old !== badge) old.remove();
    const nameCandidate = settings?.autoBlockNameSymbols && hasBlockNameSymbol(link);
    const locationCandidate = qualifiesForBlock(entry);
    const candidate = nameCandidate || locationCandidate;
    if (placement === 'header' && (candidate || idEntries.size)) {
      const account = renderedAccount(link, username);
      if (account) {
        hydrationRetries = 0;
        if (candidate && visibleForBlock(link)) {
          void checkAutoBlock(username, account, nameCandidate ? 'name' : 'location');
        }
        const byId = idEntries.get(account.userId);
        if (byId?.expires > Date.now()) entry = byId;
      } else if (candidate && sessionViewerId() && visibleForBlock(link) && !hasReactFiber(link)) {
        scheduleHydrationRetry();
      }
    }
    const location = typeof entry?.country === 'string' ? entry.country.trim() : '';
    const display = locationLabel(location);
    // Pending, empty and failed lookups do not create placeholder elements.
    if (!display) {
      badge?.remove();
      restoreUnusedHeaderRows();
      return;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.dataset.xAccountFlag = 'true';
      badge.dataset.xAccountHandle = username;
      badge.style.display = 'inline-block';
      badge.style.boxSizing = 'border-box';
      badge.style.flex = '0 0 auto';
      badge.style.whiteSpace = 'nowrap';
      badge.style.alignSelf = 'center';
      badge.style.verticalAlign = 'middle';
      badge.style.lineHeight = '1.25rem';
      badge.style.height = '1.25rem';
    }
    badge.style.marginInlineEnd = '0.35rem';
    badge.style.marginInlineStart = placement === 'header' ? '0' : '0.25rem';
    if (profileMention) {
      badge.style.flex = '0 1 auto';
      badge.style.minWidth = '0';
      badge.style.maxWidth = '100%';
      badge.style.overflow = 'hidden';
      badge.style.textOverflow = 'ellipsis';
      if (badge.parentElement !== link || badge !== link.firstElementChild) {
        link.insertBefore(badge, link.firstChild);
      }
    } else {
      if (placement === 'header') {
        // Do not overwrite X's hidden state with our inline flex display.
        // Hidden rows can still be mounted and fetched before they are shown.
        if (row.hidden || row.closest?.('[hidden]') ||
          row.classList?.contains('hidden') ||
          window.getComputedStyle?.(row).display === 'none') {
          badge?.remove();
          restoreUnusedHeaderRows();
          return;
        }
        // X's inner display-name wrapper defaults to a flex column.
        styleHeaderRow(row);
      }
      if (badge.parentElement !== row || badge.nextElementSibling !== link) {
        row.insertBefore(badge, link);
      }
    }

    const via = entry.source ? placeLabel(sourcePlace(entry.source)) : '';
    const text = via && via !== placeLabel(location) ? display + ' via ' + via : display;
    if (badge.textContent !== text) badge.textContent = text;
    badge.style.fontFamily = CHIP_FONT_FAMILY;
    badge.style.fontSize = '0.75rem';
    badge.style.paddingInline = '0.35rem';
    const southAsia = isSouthAsianLocation(location);
    const highlight = !isConfirmed(entry) && settings?.highlightUncertain === true;
    badge.style.backgroundColor = southAsia ? SOUTH_ASIA_BACKGROUND :
      highlight ? UNCERTAIN_BACKGROUND : '#f5f5f5';
    badge.style.color = southAsia ? SOUTH_ASIA_TEXT : '#171717';
    badge.style.borderRadius = '0';
    const label = 'Account based in ' + location + ' (according to X)' +
      (entry.source ? '; connected via ' + entry.source : '') +
      (entry.accurate !== true ? '; X has not confirmed this location' : '') +
      (entry.createdCountryAccurate !== true ? '; X has not confirmed the account creation country' : '');
    badge.title = label;
    badge.setAttribute('aria-label', label);
  }

  function paintUsername(username) {
    const current = entries.get(username);
    const valid = current?.expires > Date.now() ? current : null;
    for (const item of findHandles()) {
      if (item.username === username) paint(item, valid);
    }
  }

  function enqueue(username, priority = false) {
    const current = entries.get(username);
    if (current?.expires > Date.now() || inFlight.has(username)) return;
    if (queued.has(username)) {
      if (priority) {
        urgent.add(username);
        const index = queue.indexOf(username);
        if (index > 0) queue.unshift(...queue.splice(index, 1));
      }
    } else {
      // New visible rows must not get stuck behind a full prefetch queue.
      if (priority && queue.length >= MAX_QUEUE) {
        const index = queue.findLastIndex(name => !urgent.has(name));
        if (index >= 0) {
          const dropped = queue.splice(index, 1)[0];
          queued.delete(dropped);
        }
      }
      if (queue.length < MAX_QUEUE) {
        queued.add(username);
        if (priority) {
          urgent.add(username);
          queue.unshift(username);
        } else {
          queue.push(username);
        }
      }
    }
    pump();
  }

  function delayRetry(until) {
    retryAt = Math.max(retryAt, until);
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryAt = 0;
      scan();
    }, Math.max(1, retryAt - Date.now()));
  }

  function storeLocation(username, result) {
    entries.set(username, { ...result, expires: Date.now() + LOCATION_TTL });
  }

  function refreshLocation(username, priority) {
    void browser.runtime.sendMessage({ type: 'lookup', username, priority, refresh: true })
      .then(result => {
        if (result?.success) {
          storeLocation(username, result);
          paintUsername(username);
        }
      }).catch(() => {});
  }

  function pump() {
    if (Date.now() < retryAt) return;
    while (inFlight.size < MAX_IN_FLIGHT && queue.length) {
      const username = queue.shift();
      queued.delete(username);
      if (entries.get(username)?.expires > Date.now()) continue;
      inFlight.add(username);
      const priority = urgent.delete(username);
      void browser.runtime.sendMessage({ type: 'lookup', username, priority })
        .then(result => {
          if (result?.success) {
            storeLocation(username, result);
            if (result.refresh) refreshLocation(username, priority);
          } else if (result?.retryAt > Date.now()) {
            delayRetry(result.retryAt);
          } else {
            // Transient API failures should not become a permanent "no location".
            entries.set(username, { country: null, expires: Date.now() + LOOKUP_FAILURE_TTL });
          }
        }).catch(() => {
          entries.set(username, { country: null, expires: Date.now() + LOOKUP_FAILURE_TTL });
        }).finally(() => {
          inFlight.delete(username);
          paintUsername(username);
          pump();
        });
    }
  }

  function scan() {
    const now = Date.now();
    for (const [row, previous] of blockedRows) {
      const sameRow = row.isConnected && row.dataset.index === previous.index;
      if (sameRow && previous.link && row.contains(previous.link) &&
        previous.link.getAttribute('href') === previous.href) continue;
      const unavailable = sameRow && row.textContent.trim() === 'This post is unavailable.' &&
        !row.querySelector('article, [role="article"], a, button');
      row.toggleAttribute('data-x-account-blocked-placeholder', unavailable);
      if (unavailable) previous.link = null;
      else blockedRows.delete(row);
    }
    for (const [key, expiry] of blockChecks) {
      if (expiry <= now) blockChecks.delete(key);
    }
    for (const locations of [entries, idEntries]) {
      for (const [key, entry] of locations) {
        if (entry.expires <= now) locations.delete(key);
      }
    }
    const items = findHandles();
    // React can reuse an existing row while its name/handle are being changed.
    // Reconcile every chip with currently matched names, not just bio links.
    const validBadges = new Map();
    for (const item of items) {
      const row = item.placement === 'profile-mention' ? item.link : item.link.parentElement;
      if (!row) continue;
      if (!validBadges.has(row)) validBadges.set(row, new Set());
      validBadges.get(row).add(item.username);
    }
    for (const badge of document.querySelectorAll('[data-x-account-flag="true"]')) {
      if (!validBadges.get(badge.parentElement)?.has(badge.dataset.xAccountHandle)) {
        badge.remove();
      }
    }
    restoreUnusedHeaderRows();
    const mountedNames = new Set(items.map(item => item.username));
    // React unmounts virtualized rows; discard queued work for removed rows.
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!mountedNames.has(queue[i])) {
        queued.delete(queue[i]);
        urgent.delete(queue[i]);
        queue.splice(i, 1);
      }
    }
    for (const item of items) {
      const current = entries.get(item.username);
      paint(item, current?.expires > Date.now() ? current : null);
    }
    // Prefetch all DOM-mounted accounts, not just accounts already in view.
    // Prioritize visible rows if the page contains a large batch.
    for (const item of items) {
      if (visible(item.link)) enqueue(item.username, true);
    }
    for (const item of items) {
      if (!visible(item.link)) enqueue(item.username);
    }
    pump();
  }

  function scheduleScan() {
    if (scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, 80);
  }

  function prioritize(event) {
    const target = event.target?.closest?.(USER_SELECTOR + ', article');
    if (!target) return;
    const match = findHandles(target).find(({ link }) => visible(link));
    if (match) enqueue(match.username, true);
  }

  if (browser.storage) {
    let settingsRequest;
    const refreshSettings = () => {
      settings = null;
      const request = browser.storage.local.get(SETTING_DEFAULTS);
      settingsRequest = request;
      void request.then(stored => {
        if (settingsRequest !== request) return;
        settings = stored;
        blockChecks.clear();
        scheduleScan();
      }).catch(() => {});
    };
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && Object.keys(SETTING_DEFAULTS).some(key => key in changes)) {
        refreshSettings();
      }
    });
    refreshSettings();
    document.addEventListener('visibilitychange', scheduleScan);
  }

  document.addEventListener('pointerover', prioritize, true);
  document.addEventListener('focusin', prioritize, true);
  window.addEventListener('scroll', scheduleScan, true);
  window.addEventListener('resize', scheduleScan);
  new MutationObserver(mutations => {
    // Our own badge styling runs on every paint. Observe site-owned inline
    // visibility changes, but do not rescan in response to our style writes.
    if (mutations.some(mutation => mutation.type !== 'attributes' ||
      mutation.attributeName !== 'style' ||
      mutation.target.dataset?.xAccountFlag !== 'true')) {
      hydrationRetries = 0;
      scheduleScan();
    }
  }).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['href', 'data-href', 'data-index', 'alt', 'class', 'hidden', 'style'],
    characterData: true
  });
  scan();
})();
