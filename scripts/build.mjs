// Builds the profile cards and the open-source section of README.md from the GitHub API.
// Only public data is used, so the output is the same whichever token runs it.
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';

const LOGIN = process.env.PROFILE_LOGIN || 'Tunaycel';
const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) throw new Error('GITHUB_TOKEN is not set');

async function gql(query, variables = {}) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (!res.ok || body.errors) throw new Error(JSON.stringify(body.errors || body));
  return body.data;
}

const PR_FIELDS = `... on PullRequest {
  title url state createdAt mergedAt additions deletions
  repository { nameWithOwner url isPrivate stargazerCount owner { login } }
}`;

async function searchPrs(q) {
  const out = [];
  let after = null;
  for (;;) {
    const d = await gql(
      `query($q: String!, $after: String) {
        search(query: $q, type: ISSUE, first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { ${PR_FIELDS} }
        }
      }`,
      { q, after },
    );
    out.push(...d.search.nodes.filter((n) => n.repository && !n.repository.isPrivate));
    if (!d.search.pageInfo.hasNextPage) return out;
    after = d.search.pageInfo.endCursor;
  }
}

async function profile() {
  const d = await gql(
    `query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
        }
        repositories(ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false, first: 100) {
          nodes { name languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
            edges { size node { name color } } } }
        }
      }
    }`,
    { login: LOGIN },
  );
  return d.user;
}

// ---------- numbers ----------

function streaks(days) {
  let longest = 0;
  let run = 0;
  for (const d of days) {
    run = d.contributionCount > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}

// Stylesheets and markup say little about what I write, so the bar counts code only.
const MARKUP = new Set(['CSS', 'SCSS', 'HTML', 'Dockerfile', 'Procfile']);

function languages(repos) {
  const totals = new Map();
  for (const r of repos) {
    for (const e of r.languages.edges) {
      if (MARKUP.has(e.node.name)) continue;
      const cur = totals.get(e.node.name) || { size: 0, color: e.node.color || '#8b949e' };
      cur.size += e.size;
      totals.set(e.node.name, cur);
    }
  }
  const all = [...totals.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.size - a.size);
  const sum = all.reduce((s, l) => s + l.size, 0) || 1;
  const top = all.slice(0, 5);
  const rest = all.slice(5).reduce((s, l) => s + l.size, 0);
  if (rest > 0) top.push({ name: 'Other', size: rest, color: '#6e7681' });
  return top.map((l) => ({ ...l, share: l.size / sum }));
}

const kfmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------- design ----------
// One visual language: a dark panel, a monospace voice and everything else built out of squares in an ice palette.

const MONO = `ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace`;
const C = {
  bg: '#06080c',
  panel: '#0a0e14',
  line: '#1b2330',
  faint: '#1b2330',
  text: '#e6edf3',
  soft: '#c9d1d9',
  muted: '#7d8590',
  ice: ['#111a24', '#0b3b52', '#0e6a8f', '#2aa7d6', '#9fe3ff'],
  glow: '#5cc8ef',
  amber: '#f0a830',
};
const W = 880;
const r1 = (n) => Math.round(n * 10) / 10;
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
// deterministic noise, so the snow falls the same way on every build
const noise = (i) => {
  const x = Math.sin(i * 12.9898 + 4.1414) * 43758.5453;
  return x - Math.floor(x);
};

function frame(h, label, body, w = W) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">
<style>text{font-family:${MONO}}</style>
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="10" fill="${C.bg}" stroke="${C.line}"/>
${body}
</svg>
`;
}

function head(y, name, cmd) {
  return `<rect x="28" y="${y - 11}" width="10" height="10" fill="${C.ice[3]}"/>
<text x="48" y="${y}" font-size="17" font-weight="700" fill="${C.text}">${esc(name)}</text>
<text x="${r1(48 + name.length * 10.2 + 14)}" y="${y}" font-size="13" fill="${C.muted}">${esc(cmd)}</text>`;
}

// Fades a shape in at `at` seconds of a `total`-second build and keeps it. Without SMIL it is simply there.
function appear(at, total, len = 0.3) {
  const a = Math.min(at / total, 0.97);
  const b = Math.min((at + len) / total, 0.99);
  return `<animate attributeName="opacity" values="0;0;1;1" keyTimes="0;${a.toFixed(3)};${b.toFixed(3)};1" dur="${total}s" fill="freeze"/>`;
}

// Calendar shades by quartile of the non-zero days, like GitHub's own graph.
function levels(counts) {
  const nz = counts.filter((n) => n > 0).sort((a, b) => a - b);
  const q = (p) => nz[Math.floor(p * (nz.length - 1))] ?? 0;
  const [q1, q2, q3] = [q(0.25), q(0.5), q(0.75)];
  return (n) => (n === 0 ? 0 : n <= q1 ? 1 : n <= q2 ? 2 : n <= q3 ? 3 : 4);
}

// 5x7 pixel font, only the glyphs the cards use
const GLYPHS = {
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  k: ['10000', '10000', '10010', '10100', '11000', '10100', '10010'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};

function glyphCells(str) {
  const out = [];
  [...str].forEach((ch, i) => {
    (GLYPHS[ch] || []).forEach((row, r) =>
      [...row].forEach((b, c) => {
        if (b === '1') out.push({ c: i * 6 + c, r });
      }),
    );
  });
  return out;
}

// ---------- hero ----------
// The last year of contributions as a calendar. The busiest days fly into place and spell my name;
// every other day falls away like snow, then the year rebuilds. Without SMIL the name simply stands.

function heroSvg(m) {
  const H = 322;
  const GT = 40;
  const GH = 182;
  const DUR = 14;
  const cells = [];
  m.calendar.forEach((w, wi) =>
    w.contributionDays.forEach((d) =>
      cells.push({ wi, di: new Date(`${d.date}T00:00:00Z`).getUTCDay(), n: d.contributionCount }),
    ),
  );
  const level = levels(cells.map((c) => c.n));

  const P1 = 15;
  const S1 = 12;
  const calW = m.calendar.length * P1 - (P1 - S1);
  const cx0 = (W - calW) / 2;
  const cy0 = GT + (GH - (7 * P1 - (P1 - S1))) / 2;
  const pos = (c) => ({ x: r1(cx0 + c.wi * P1), y: r1(cy0 + c.di * P1) });

  const NAME = 'TUNAY';
  const P2 = 26;
  const S2 = 22;
  const nameW = (NAME.length * 6 - 1) * P2 - (P2 - S2);
  const nx0 = (W - nameW) / 2;
  const targets = glyphCells(NAME)
    .map((t) => ({ x: r1(nx0 + t.c * P2), y: r1(GT + t.r * P2) }))
    .sort((a, b) => a.x - b.x || a.y - b.y);

  const ranked = cells.map((c, i) => ({ ...c, i })).sort((a, b) => b.n - a.n || a.wi - b.wi);
  const chosen = ranked.slice(0, targets.length).sort((a, b) => a.wi - b.wi || a.di - b.di);
  const chosenSet = new Set(chosen.map((c) => c.i));

  const KS = '0 0 1 1;.7 0 .3 1;0 0 1 1;.7 0 .3 1;0 0 1 1';
  const morph = (attr, from, to, kt) =>
    `<animate attributeName="${attr}" values="${from};${from};${to};${to};${from};${from}" keyTimes="${kt}" keySplines="${KS}" calcMode="spline" dur="${DUR}s" repeatCount="indefinite"/>`;

  const letters = chosen
    .map((c, k) => {
      const t = targets[k];
      const p = pos(c);
      const f = (t.x - nx0) / nameW;
      const s = 0.1 + 0.12 * f;
      const e = s + 0.13;
      const u = 0.8 + 0.06 * f;
      const ue = u + 0.11;
      const kt = [0, s, e, u, ue, 1].map((v) => v.toFixed(3)).join(';');
      const lv = level(c.n);
      const from = C.ice[lv];
      const to = lv === 4 ? C.ice[4] : lv === 3 ? C.glow : C.ice[3];
      return `<rect x="${t.x}" y="${t.y}" width="${S2}" height="${S2}" rx="2" fill="${to}">${morph('x', p.x, t.x, kt)}${morph('y', p.y, t.y, kt)}${morph('width', S1, S2, kt)}${morph('height', S1, S2, kt)}${morph('fill', from, to, kt)}</rect>`;
    })
    .join('\n');

  const snow = cells
    .map((c, i) => {
      if (chosenSet.has(i)) return '';
      const p = pos(c);
      const s = 0.1 + 0.1 * noise(i);
      const e = s + 0.16 + 0.08 * noise(i + 7);
      const u = 0.8 + 0.05 * noise(i + 3);
      const ue = u + 0.12;
      const fall = r1(70 + 120 * noise(i + 11));
      const dx = r1((noise(i + 5) - 0.5) * 28);
      const k4 = [0, s, e, u, 1].map((v) => v.toFixed(3)).join(';');
      const k5 = [0, s, e, u, ue, 1].map((v) => v.toFixed(3)).join(';');
      return `<rect x="${p.x}" y="${p.y}" width="${S1}" height="${S1}" rx="2" fill="${C.ice[level(c.n)]}" opacity="0"><animate attributeName="opacity" values="1;1;0;0;1;1" keyTimes="${k5}" dur="${DUR}s" repeatCount="indefinite"/><animate attributeName="y" values="${p.y};${p.y};${r1(p.y + fall)};${p.y};${p.y}" keyTimes="${k4}" keySplines="0 0 1 1;.5 0 1 1;0 0 1 1;0 0 1 1" calcMode="spline" dur="${DUR}s" repeatCount="indefinite"/><animate attributeName="x" values="${p.x};${p.x};${r1(p.x + dx)};${p.x};${p.x}" keyTimes="${k4}" dur="${DUR}s" repeatCount="indefinite"/></rect>`;
    })
    .join('');

  const y1 = GT + GH + 44;
  const y2 = y1 + 28;
  const body = `<defs><clipPath id="hero"><rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="10"/></clipPath></defs>
<g clip-path="url(#hero)">
${snow}
${letters}
</g>
<line x1="56" y1="${y1 - 30}" x2="${W - 56}" y2="${y1 - 30}" stroke="${C.line}"/>
<text x="56" y="${y1}" font-size="22" font-weight="700" fill="${C.text}">Hüseyin Tunay Çelik</text>
<text x="${W - 56}" y="${y1}" font-size="14" fill="${C.muted}" text-anchor="end">Wrocław, PL</text>
<text x="56" y="${y2}" font-size="15" fill="${C.ice[3]}">software engineer · cloud, security &amp; AI</text>
<text x="${W - 56}" y="${y2}" font-size="12" fill="${C.muted}" text-anchor="end">drawn from ${m.contributions.toLocaleString('en-US')} contributions, last 12 months</text>`;
  return frame(H, 'Hüseyin Tunay Çelik: software engineer, cloud, security and AI. The last year of contributions forms the name.', body);
}

// ---------- link buttons ----------

const ICONS = {
  portfolio: ['001111100', '010010010', '100010001', '111111111', '100010001', '111111111', '100010001', '010010010', '001111100'],
  linkedin: ['111111111', '101111111', '111111111', '101000111', '101011011', '101011011', '101011011', '111111111', '111111111'],
  email: ['111111111', '110000011', '101000101', '100101001', '100010001', '100000001', '111111111'],
  oracle: ['001111100', '010000010', '100000001', '100000001', '010000010', '001111100'],
};
const BUTTONS = {
  portfolio: ['Portfolio', 'huseyintunaycelik.xyz'],
  linkedin: ['LinkedIn', 'in/huseyin-tunay-celik'],
  email: ['Email', 'h.tunay.celik@gmail.com'],
  oracle: ['Oracle Cloud', 'OCI 2025 Foundations'],
};

function buttonSvg(key) {
  const bmp = ICONS[key];
  const px = 3;
  const top = (56 - bmp.length * px) / 2;
  const icon = bmp
    .flatMap((row, r) =>
      [...row].map((b, c) =>
        b === '1' ? `<rect x="${14 + c * px}" y="${top + r * px}" width="${px - 0.5}" height="${px - 0.5}" fill="${C.ice[3]}"/>` : '',
      ),
    )
    .join('');
  const [label, sub] = BUTTONS[key];
  return frame(
    56,
    `${label}: ${sub}`,
    `${icon}
<text x="52" y="25" font-size="14" font-weight="700" fill="${C.text}">${esc(label)}</text>
<text x="52" y="42" font-size="10.5" fill="${C.muted}">${esc(sub)}</text>`,
    206,
  );
}

// ---------- now ----------
// Current roles read like a cluster: one pod per job.

const NOW = [
  { pod: 'bluesense/backend', role: 'Back End Developer · intern', since: '2026-09', notes: 'Smart Beauty AWS infra · 2 new apps' },
  { pod: 'voxgig/open-source', role: 'Open Source Contributor', since: '2026-10', notes: 'Resend SDK · 522 tests · Jostraca essay' },
  { pod: 'nest2move/dev', role: 'Software Development · intern', since: '2026-03', notes: 'JWT auth · local LLM over ~110 sites' },
  { pod: 'birthday-msg/sec', role: 'Software Dev & Cybersecurity · intern', since: '2026-10', notes: 'RBAC admin dashboard, 4 account tiers' },
  { pod: 'wsb-merito/thesis', role: 'B.Eng. Computer Science · final year', since: null, notes: 'defence Feb 2027 · see thesis below', status: 'Writing' },
];

function age(since, today) {
  if (!since) return '—';
  const [y1, m1] = since.split('-').map(Number);
  const [y2, m2] = today.split('-').map(Number);
  const mo = (y2 - y1) * 12 + (m2 - m1);
  if (mo < 1) return '<1mo';
  if (mo < 12) return `${mo}mo`;
  return `${Math.floor(mo / 12)}y${mo % 12 ? `${mo % 12}mo` : ''}`;
}

function nowSvg(m) {
  const T = 3;
  const X = { name: 28, ready: 304, status: 370, age: 478, notes: 540 };
  const rows = NOW.map((r, i) => {
    const y = 120 + i * 48;
    const status = r.status || 'Running';
    return `<g>${appear(0.3 + i * 0.3, T)}
<text x="${X.name}" y="${y}" font-size="14" font-weight="700" fill="${C.ice[4]}">${esc(r.pod)}</text>
<text x="${X.name}" y="${y + 18}" font-size="12" fill="${C.muted}">${esc(r.role)}</text>
<text x="${X.ready}" y="${y}" font-size="13" fill="${C.soft}">1/1</text>
<rect x="${X.status}" y="${y - 9}" width="8" height="8" fill="${status === 'Running' ? C.ice[3] : C.amber}"/>
<text x="${X.status + 14}" y="${y}" font-size="13" fill="${C.soft}">${status}</text>
<text x="${X.age}" y="${y}" font-size="13" fill="${C.soft}">${age(r.since, m.updated)}</text>
<text x="${X.notes}" y="${y}" font-size="13" fill="${C.soft}">${esc(clip(r.notes, 40))}</text>
${i < NOW.length - 1 ? `<line x1="28" y1="${y + 30}" x2="${W - 28}" y2="${y + 30}" stroke="${C.line}" stroke-dasharray="2 4"/>` : ''}</g>`;
  }).join('\n');
  const cols = Object.entries({ NAME: X.name, READY: X.ready, STATUS: X.status, AGE: X.age, NOTES: X.notes })
    .map(([k, x]) => `<text x="${x}" y="86" font-size="11" fill="${C.muted}">${k}</text>`)
    .join('');
  return frame(354, 'Now: BlueSense back end, Voxgig open source, Nest2Move, Birthday Messaging, B.Eng. thesis', `${head(38, 'now', 'kubectl get pods -n career')}
${cols}
${rows}`);
}

// ---------- open source ----------
// One ledger: a filled square per merged pull request, a hollow one per pull request still in review.

function groupByRepo(merged, open) {
  const map = new Map();
  const add = (p, key) => {
    const k = p.repository.nameWithOwner;
    if (!map.has(k)) map.set(k, { repo: p.repository, merged: [], open: [] });
    map.get(k)[key].push(p);
  };
  merged.forEach((p) => add(p, 'merged'));
  open.forEach((p) => add(p, 'open'));
  for (const g of map.values()) {
    g.merged.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
    g.open.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  return [...map.values()].sort(
    (a, b) => b.merged.length - a.merged.length || b.open.length - a.open.length || b.repo.stargazerCount - a.repo.stargazerCount,
  );
}

function ossSvg(groups, m) {
  const T = 3.5;
  const top = 104;
  const RH = 46;
  const SX = 470;
  const MAXSQ = 28;
  const rows = groups.map((g, i) => {
    const y = top + i * RH;
    const [owner, name] = g.repo.nameWithOwner.split('/');
    const full = clip(`${owner}/${name}`, 44);
    const ownerShown = full.length > owner.length ? owner : full;
    const nameShown = full.slice(ownerShown.length + 1);
    const latest = [...g.merged, ...g.open].sort((a, b) =>
      (b.mergedAt || b.createdAt).localeCompare(a.mergedAt || a.createdAt),
    )[0];
    const marks = [...g.merged.map(() => 'm'), ...g.open.map(() => 'o')];
    const shown = marks.length > MAXSQ ? marks.slice(0, MAXSQ - 1) : marks;
    const squares = shown
      .map((k, j) => {
        const x = SX + j * 10 + (k === 'o' && g.merged.length && j >= g.merged.length ? 6 : 0);
        const a = appear(0.2 + i * 0.12 + j * 0.035, T, 0.2);
        return k === 'm'
          ? `<rect x="${x}" y="${y - 10}" width="8" height="8" fill="${C.ice[3]}">${a}</rect>`
          : `<rect x="${x + 0.75}" y="${y - 9.25}" width="6.5" height="6.5" fill="none" stroke="${C.amber}" stroke-width="1.5">${a}</rect>`;
      })
      .join('');
    const more = marks.length > shown.length
      ? `<text x="${SX + shown.length * 10 + 10}" y="${y}" font-size="11" fill="${C.muted}">+${marks.length - shown.length}</text>`
      : '';
    const count = g.merged.length
      ? `<text x="${W - 28}" y="${y}" font-size="12" fill="${C.soft}" text-anchor="end">${g.merged.length} merged</text>`
      : '';
    const review = g.open.length
      ? `<text x="${W - 28}" y="${y + (g.merged.length ? 18 : 0)}" font-size="12" fill="${C.amber}" text-anchor="end">${g.open.length} in review</text>`
      : '';
    return `<text x="28" y="${y}" font-size="14"><tspan fill="${C.muted}">${esc(ownerShown)}${nameShown ? '/' : ''}</tspan><tspan fill="${C.ice[4]}" font-weight="700">${esc(nameShown)}</tspan></text>
${g.repo.stargazerCount ? `<text x="${SX - 18}" y="${y}" font-size="12" fill="${C.amber}" text-anchor="end">★ ${kfmt(g.repo.stargazerCount)}</text>` : ''}
${squares}${more}${count}${review}
<text x="28" y="${y + 18}" font-size="12" fill="${C.muted}">${esc(clip(latest.title, 54))}</text>`;
  }).join('\n');
  const H = top + groups.length * RH + 6;
  return frame(H, `Open source: ${m.ossMerged} pull requests merged upstream across ${m.ossRepos} projects, ${m.ossOpen} in review`, `${head(38, 'open source', 'gh search prs --author Tunaycel')}
<text x="28" y="68" font-size="13" fill="${C.soft}">${m.ossMerged} merged upstream across ${m.ossRepos} projects · <tspan fill="${C.amber}">${m.ossOpen} in review</tspan></text>
<rect x="${W - 196}" y="59" width="8" height="8" fill="${C.ice[3]}"/><text x="${W - 182}" y="67" font-size="11" fill="${C.muted}">merged</text>
<rect x="${W - 118.25}" y="59.75" width="6.5" height="6.5" fill="none" stroke="${C.amber}" stroke-width="1.5"/><text x="${W - 104}" y="67" font-size="11" fill="${C.muted}">in review</text>
${rows}`);
}

// ---------- thesis ----------
// The lab's response path as a pipeline: attack traffic runs amber until Sentinel raises it, then the playbook acts.

function thesisSvg() {
  const NODES = [
    ['attacker', 'ssh brute-force'],
    ['vm · sshd', 'auth logs'],
    ['sentinel', 'KQL rule fires'],
    ['logic app', 'playbook runs'],
    ['nsg', 'deny source ip'],
  ];
  const NW = 136;
  const GAP = 36;
  const NY = 120;
  const NH = 56;
  const xs = NODES.map((_, i) => 28 + i * (NW + GAP));
  const nodes = NODES.map(([a, b], i) => `<rect x="${xs[i]}" y="${NY}" width="${NW}" height="${NH}" rx="6" fill="${C.panel}" stroke="${i === 0 ? C.amber : i === 4 ? C.ice[3] : C.line}"/>
<text x="${xs[i] + 12}" y="${NY + 24}" font-size="13" font-weight="700" fill="${C.text}">${a}</text>
<text x="${xs[i] + 12}" y="${NY + 42}" font-size="11" fill="${C.muted}">${b}</text>`).join('\n');
  const cy = NY + NH / 2;
  const dots = xs.slice(0, -1).map((x) => {
    const out = [];
    for (let d = x + NW + 6; d <= x + NW + GAP - 8; d += 8) out.push(`<rect x="${d}" y="${cy - 1}" width="3" height="3" fill="${C.ice[1]}"/>`);
    return out.join('');
  }).join('');

  // the packet hops gap by gap; inside a node it is "being processed" and hidden
  const DUR = 6;
  const span = 0.8 / 4;
  const xv = [];
  const kt = [];
  const op = [];
  const fl = [];
  xs.slice(0, -1).forEach((x, i) => {
    const a = i * span;
    const b = a + span * 0.6;
    xv.push(x + NW + 2, x + NW + GAP - 10, x + NW + GAP - 10);
    kt.push(a, b, a + span);
    op.push(1, 1, 0);
    fl.push(i < 2 ? C.amber : C.ice[4]);
  });
  xv.push(xs[4] - 10);
  kt.push(1);
  op.push(0);
  const k = kt.map((v) => Math.min(v, 1).toFixed(3)).join(';');
  const flKt = [0, 2 * span, 1].map((v) => v.toFixed(3)).join(';');
  const packet = `<rect x="${xv[0]}" y="${cy - 4}" width="8" height="8" fill="${C.amber}">
<animate attributeName="x" values="${xv.join(';')}" keyTimes="${k}" dur="${DUR}s" repeatCount="indefinite"/>
<animate attributeName="opacity" values="${op.join(';')}" keyTimes="${k}" calcMode="discrete" dur="${DUR}s" repeatCount="indefinite"/>
<animate attributeName="fill" values="${C.amber};${C.ice[4]};${C.ice[4]}" keyTimes="${flKt}" calcMode="discrete" dur="${DUR}s" repeatCount="indefinite"/>
</rect>`;
  const blocked = `<text x="${xs[4] + NW}" y="${NY + NH + 22}" font-size="12" fill="${C.ice[3]}" text-anchor="end">✓ blocked, no human in the loop<animate attributeName="opacity" values="0;0;1;1;0" keyTimes="0;0.78;0.82;0.97;1" dur="${DUR}s" repeatCount="indefinite"/></text>`;

  const TAGS = ['Microsoft Sentinel', 'KQL', 'Logic Apps', 'Azure Monitor', 'Terraform', 'NIST SP 800-207'];
  let tx = 28;
  const tags = TAGS.map((t) => {
    const w = t.length * 7.2 + 16;
    const s = `<rect x="${tx}" y="262" width="${r1(w)}" height="22" rx="4" fill="none" stroke="${C.line}"/><text x="${r1(tx + 8)}" y="277" font-size="12" fill="${C.ice[3]}">${esc(t)}</text>`;
    tx += w + 8;
    return s;
  }).join('');

  return frame(306, 'Thesis: automated incident response under Zero Trust, MTTR reduction in Microsoft Azure IaaS', `${head(38, 'thesis', 'cat thesis.md')}
<text x="28" y="72" font-size="16" font-weight="700" fill="${C.text}">Automated incident response under Zero Trust</text>
<text x="28" y="94" font-size="13" fill="${C.muted}">MTTR reduction in Microsoft Azure IaaS · B.Eng., defence Feb 2027</text>
${dots}
${nodes}
${packet}
${blocked}
<text x="28" y="226" font-size="12" fill="${C.soft}">MTTR split into ingestion, detection and response latency over repeated scripted trials</text>
<text x="28" y="246" font-size="12" fill="${C.soft}">7 Terraform modules · one-command deploy and teardown · least-privilege identities · CI on every PR</text>
${tags}`);
}

// ---------- selected work ----------

const LANG = { TypeScript: '#3178c6', Rust: '#dea584', Python: '#3572A5' };
const WORK = [
  { name: 'computer-guardian', url: 'https://github.com/Tunaycel/computer-guardian', lang: 'Rust', tags: 'Tauri · React',
    desc: 'Windows storage review: SHA-256 duplicate analysis and a journaled, no-overwrite quarantine.' },
  { name: 'resend-voxgig-sdk', url: 'https://github.com/Tunaycel/resend-voxgig-sdk', lang: 'TypeScript', tags: 'Voxgig · OpenAPI',
    desc: "TypeScript SDK generated from Resend's OpenAPI spec, 522 tests on Ubuntu and Windows CI." },
  { name: 'jostraca-critical-review', url: 'https://github.com/Tunaycel/jostraca-critical-review/blob/main/article.md', lang: 'TypeScript', tags: 'essay · 8 experiments',
    desc: "Critical essay on Voxgig's code generator: what survives when generated code is edited by hand." },
  { name: 'portfolio', url: 'https://github.com/Tunaycel/portfolio', lang: 'TypeScript', tags: 'Next.js · R3F',
    desc: 'My site as one scroll-driven descent through a 3D world.' },
  { name: 'emlakplus', url: 'https://github.com/Tunaycel/emlakplus-ai-case-study', lang: 'TypeScript', tags: 'Next.js 16 · Playwright', badge: 'case study',
    desc: 'Real-estate CRM and AI marketing SaaS. I owned the frontend in a team of three.' },
  { name: 'data-stock', url: 'https://github.com/Tunaycel/data-stock-case-study', lang: 'Python', tags: 'FastAPI · PostgreSQL', badge: 'case study',
    desc: 'Inventory system: I built the campaign pricing engine and the multi-warehouse base.' },
];

function wrap(text, max) {
  const lines = [];
  let cur = '';
  for (const word of text.split(' ')) {
    if (cur && (cur + ' ' + word).length > max) {
      lines.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  if (cur) lines.push(cur);
  return lines;
}

function workSvg(p, i) {
  const w = 430;
  const lines = wrap(p.desc, 46).slice(0, 3);
  const deco = [0, 1, 2, 3, 4, 5, 6, 7, 8]
    .filter((j) => noise(i * 9 + j) > 0.45)
    .map((j) => `<rect x="${w - 52 + (j % 3) * 9}" y="${18 + Math.floor(j / 3) * 9}" width="7" height="7" fill="${C.ice[1 + Math.floor(noise(i * 9 + j + 50) * 3)]}"/>`)
    .join('');
  const badge = p.badge
    ? `<rect x="${42 + p.name.length * 9.6 + 10}" y="22" width="${p.badge.length * 6.6 + 12}" height="18" rx="4" fill="none" stroke="${C.line}"/><text x="${42 + p.name.length * 9.6 + 16}" y="35" font-size="11" fill="${C.muted}">${p.badge}</text>`
    : '';
  return frame(168, `${p.name}: ${p.desc}`, `<rect x="24" y="25" width="10" height="10" fill="${C.ice[3]}"/>
<text x="42" y="35" font-size="16" font-weight="700" fill="${C.ice[4]}">${esc(p.name)}</text>
${badge}${deco}
${lines.map((l, k) => `<text x="24" y="${70 + k * 20}" font-size="13" fill="${C.soft}">${esc(l)}</text>`).join('\n')}
<rect x="24" y="137" width="9" height="9" fill="${LANG[p.lang]}"/>
<text x="40" y="146" font-size="12" fill="${C.text}">${p.lang}</text>
<text x="${40 + p.lang.length * 7.2 + 14}" y="146" font-size="12" fill="${C.muted}">${esc(p.tags)}</text>`, w);
}

// ---------- stats ----------

function pixelNumber(str, x, y, px, colour, T, delay) {
  return glyphCells(str)
    .map(({ c, r }) => `<rect x="${r1(x + c * px)}" y="${r1(y + r * px)}" width="${px - 1}" height="${px - 1}" fill="${colour}">${appear(delay + (6 - r) * 0.06 + c * 0.01, T, 0.15)}</rect>`)
    .join('');
}

function statsSvg(m) {
  const T = 3.5;
  const tiles = [
    [String(m.ossMerged), C.ice[4], 'merged upstream', `across ${m.ossRepos} projects`],
    [String(m.ossOpen), C.amber, 'in review upstream', `across ${m.ossOpenNames.length} projects`],
    [String(m.ownMerged), C.ice[3], 'PRs in my own repos', 'public repositories'],
    [m.contributions >= 10000 ? kfmt(m.contributions) : String(m.contributions), C.ice[3], 'contributions', 'last 12 months'],
  ].map(([v, col, label, sub], i) => {
    const x = 28 + i * 209;
    return `<rect x="${x}" y="62" width="197" height="124" rx="8" fill="${C.panel}" stroke="${C.line}"/>
${pixelNumber(v, x + 18, 78, 7, col, T, 0.2 + i * 0.25)}
<text x="${x + 18}" y="150" font-size="13" fill="${C.text}">${label}</text>
<text x="${x + 18}" y="170" font-size="11" fill="${C.muted}">${sub}</text>`;
  }).join('\n');

  // weekly contributions settle like snow: each square drops into its stack
  const max = Math.max(...m.weekly, 1);
  const P = (W - 56) / m.weekly.length;
  const S = Math.min(12, P - 3);
  const base = 322;
  const drift = m.weekly.map((wk, c) => {
    const x = r1(28 + c * P);
    const n = wk > 0 ? Math.max(1, Math.round((6 * wk) / max)) : 0;
    if (!n) return `<rect x="${x}" y="${base - 2}" width="${r1(S)}" height="2" fill="${C.faint}"/>`;
    return Array.from({ length: n }, (_, j) => {
      const y = base - S - j * (S + 3);
      const at = 0.3 + c * 0.03 + j * 0.12;
      const a = Math.min(at / T, 0.95).toFixed(3);
      const b = Math.min((at + 0.35) / T, 0.98).toFixed(3);
      return `<rect x="${x}" y="${r1(y)}" width="${r1(S)}" height="${r1(S)}" rx="1.5" fill="${C.ice[Math.min(4, 1 + j)]}"><animate attributeName="y" values="${r1(y - 46)};${r1(y - 46)};${r1(y)};${r1(y)}" keyTimes="0;${a};${b};1" dur="${T}s" fill="freeze"/>${appear(at, T, 0.15)}</rect>`;
    }).join('');
  }).join('');

  // languages as a 25x4 waffle, one square per percent
  const cellsPer = m.langs.map((l) => Math.floor(l.share * 100));
  let left = 100 - cellsPer.reduce((a, b) => a + b, 0);
  m.langs
    .map((l, i) => ({ i, rem: l.share * 100 - cellsPer[i] }))
    .sort((a, b) => b.rem - a.rem)
    .forEach(({ i }) => {
      if (left-- > 0) cellsPer[i]++;
    });
  const order = m.langs.flatMap((l, i) => Array(cellsPer[i]).fill(l.color));
  const waffle = order.map((col, k) => {
    const cx = Math.floor(k / 4);
    const ry = k % 4;
    return `<rect x="${28 + cx * 13}" y="${370 + ry * 13}" width="11" height="11" rx="1.5" fill="${col}">${appear(1 + (cx + ry) * 0.03, T, 0.2)}</rect>`;
  }).join('');
  const legend = m.langs.map((l, i) => {
    const x = 400 + Math.floor(i / 3) * 236;
    const y = 382 + (i % 3) * 20;
    return `<rect x="${x}" y="${y - 9}" width="9" height="9" fill="${l.color}"/><text x="${x + 16}" y="${y}" font-size="13" fill="${C.text}">${esc(l.name)}</text><text x="${x + 200}" y="${y}" font-size="12" fill="${C.muted}" text-anchor="end">${(l.share * 100).toFixed(1)}%</text>`;
  }).join('');

  return frame(448, `Stats: ${m.ossMerged} merged upstream, ${m.ossOpen} in review, ${m.ownMerged} pull requests in my own repositories, ${m.contributions} contributions in the last year`, `${head(38, 'stats', 'gh api graphql --paginate')}
${tiles}
<text x="28" y="222" font-size="12" fill="${C.muted}">weekly contributions · last 12 months</text>
<text x="${W - 28}" y="222" font-size="12" fill="${C.muted}" text-anchor="end">${m.activeDays} active days · longest streak ${m.longest} days</text>
${drift}
<text x="28" y="356" font-size="12" fill="${C.muted}">languages · public repositories, code only</text>
${waffle}
${legend}`);
}

// ---------- footer ----------
// A status page for the last 90 days: one bar per day, lit when something shipped.

function statusSvg(m) {
  const T = 2.5;
  const days = m.days.slice(-90);
  const level = levels(days.map((d) => d.contributionCount));
  const P = (W - 56) / days.length;
  const bars = days.map((d, i) => {
    const lv = level(d.contributionCount);
    return `<rect x="${r1(28 + i * P)}" y="56" width="${r1(P - 2.5)}" height="28" rx="1.5" fill="${lv ? C.ice[Math.max(2, lv)] : C.faint}">${appear(0.2 + i * 0.02, T, 0.15)}</rect>`;
  }).join('');
  const active = days.filter((d) => d.contributionCount > 0).length;
  return frame(124, `Open to full-time roles. ${active} of the last 90 days had commits.`, `<rect x="28" y="23" width="10" height="10" fill="${C.ice[3]}"/>
<text x="48" y="33" font-size="15" font-weight="700" fill="${C.text}">all systems operational</text>
<text x="${W - 28}" y="33" font-size="13" fill="${C.soft}" text-anchor="end">open to full-time roles · Wrocław · hybrid or remote (EU)</text>
${bars}
<text x="28" y="106" font-size="11" fill="${C.muted}">90 days ago</text>
<text x="${W / 2}" y="106" font-size="11" fill="${C.muted}" text-anchor="middle">${active} of 90 days with commits</text>
<text x="${W - 28}" y="106" font-size="11" fill="${C.muted}" text-anchor="end">today</text>`);
}

// ---------- README ----------

function replaceBetween(text, tag, body) {
  const re = new RegExp(`(<!-- ${tag}:START -->)[\\s\\S]*?(<!-- ${tag}:END -->)`);
  if (!re.test(text)) throw new Error(`README is missing the ${tag} markers`);
  return text.replace(re, `$1\n${body}\n$2`);
}

function ossLinks(groups) {
  return `<p align="center"><sub>${groups
    .map((g) => `<a href="${g.repo.url}/pulls?q=is%3Apr+author%3A${LOGIN}">${esc(g.repo.nameWithOwner)}</a>`)
    .join(' · ')}</sub></p>`;
}

function workSection() {
  const cards = WORK.map(
    (p) => `<a href="${p.url}"><img alt="${esc(`${p.name}: ${p.desc}`)}" src="assets/work/${p.name}.svg" width="49%"></a>`,
  );
  const rows = [];
  for (let i = 0; i < cards.length; i += 2) rows.push(`<p>\n${cards.slice(i, i + 2).join('\n')}\n</p>`);
  return rows.join('\n');
}

// ---------- main ----------

const [user, merged, openExternal] = await Promise.all([
  profile(),
  searchPrs(`author:${LOGIN} is:pr is:merged is:public`),
  searchPrs(`author:${LOGIN} is:pr is:open is:public -user:${LOGIN}`),
]);

const external = merged.filter((p) => p.repository.owner.login.toLowerCase() !== LOGIN.toLowerCase());
const cal = user.contributionsCollection.contributionCalendar;
const days = cal.weeks.flatMap((w) => w.contributionDays);
const metrics = {
  ownMerged: merged.length - external.length,
  ossOpen: openExternal.length,
  ossOpenNames: [...new Set(openExternal.map((p) => p.repository.nameWithOwner))],
  ossMerged: external.length,
  ossRepos: new Set(external.map((p) => p.repository.nameWithOwner)).size,
  contributions: cal.totalContributions,
  calendar: cal.weeks,
  days,
  weekly: cal.weeks.map((w) => w.contributionDays.reduce((s, d) => s + d.contributionCount, 0)),
  activeDays: days.filter((d) => d.contributionCount > 0).length,
  longest: streaks(days),
  langs: languages(user.repositories.nodes),
  updated: new Date().toISOString().slice(0, 10),
};

const groups = groupByRepo(external, openExternal);
await rm('assets', { recursive: true, force: true });
await mkdir('assets/work', { recursive: true });
await writeFile('assets/hero.svg', heroSvg(metrics));
for (const key of Object.keys(BUTTONS)) await writeFile(`assets/btn-${key}.svg`, buttonSvg(key));
await writeFile('assets/now.svg', nowSvg(metrics));
await writeFile('assets/oss.svg', ossSvg(groups, metrics));
await writeFile('assets/thesis.svg', thesisSvg());
for (const [i, p] of WORK.entries()) await writeFile(`assets/work/${p.name}.svg`, workSvg(p, i));
await writeFile('assets/stats.svg', statsSvg(metrics));
await writeFile('assets/status.svg', statusSvg(metrics));

let readme = await readFile('README.md', 'utf8');
readme = replaceBetween(readme, 'OSS', ossLinks(groups));
readme = replaceBetween(readme, 'WORK', workSection());
await writeFile('README.md', readme);

console.log(JSON.stringify({ ...metrics, calendar: undefined, days: undefined, weekly: undefined, langs: metrics.langs.map((l) => l.name) }));
