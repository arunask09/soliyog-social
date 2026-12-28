#!/usr/bin/env node
/*
 * Publish one approved queue item to Facebook + Instagram (Meta Graph API), LinkedIn —
 * posted through Buffer (api.buffer.com), since Soliyog isn't a registered entity and
 * can't get LinkedIn's own Community Management API approved — and Telegram (Bot API).
 * Buffer already holds the OAuth connection to the Soliyog LinkedIn Page; we just call
 * its GraphQL createPost mutation. All four platforms are on by default
 * (`front.platforms`); set it explicitly on a queue item to opt one out, e.g.
 * `platforms: [instagram, facebook]`.
 *
 * Telegram is the one soft-optional platform: unlike LinkedIn, a missing
 * TELEGRAM_BOT_TOKEN / TELEGRAM_CHANNEL_ID does not fail the run — it's skipped with a
 * warning, since it became a default platform before the bot/channel existed.
 *
 *   node post.mjs                 # next approved item with date <= today
 *   node post.mjs --slug <slug>   # a specific item
 *   node post.mjs --dry-run       # print payloads, post nothing
 *
 * Env (from automation/.env or real env): META_TOKEN, FB_PAGE_ID, IG_USER_ID, GH_REPO,
 * BUFFER_TOKEN, BUFFER_LINKEDIN_CHANNEL_ID (needed unless an item opts out of linkedin),
 * TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL_ID (optional — telegram soft-skips without them),
 * TELEGRAM_INVITE_LINK (optional — public t.me/<handle> join link; when set, adds a
 * "join our Telegram" line to the FB first comment cross-promoting the channel),
 * TELEGRAM_ADMIN_CHAT_ID (optional — when set, the bot DMs the admin the poster + a
 * WhatsApp-formatted caption to paste into the WhatsApp Channel; see whatsapp-handoff.mjs)
 * (GH_REPO = "user/repo" of the PUBLIC repo this folder is pushed to — for the image URL).
 *
 * On success it commits the queue file (status: posted) and the rendered images back to
 * the repo and pushes — CI checks out fresh each run, so an uncommitted status would
 * re-post the same item on the next cron. FB gets the 2x PNG, IG + LinkedIn get the
 * 1080x1350 JPEG.
 */
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { HERE, listItems, readItem, setFront, buildImage, tagLinks } from './lib.mjs';
import { fetchJob } from './lib-job.mjs';
import { whatsappCaption, sendHandoff } from './whatsapp-handoff.mjs';

const envp = resolve(HERE, '.env');
if (existsSync(envp)) for (const l of readFileSync(envp, 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const { META_TOKEN, FB_PAGE_ID, IG_USER_ID, GH_REPO, BUFFER_TOKEN, BUFFER_LINKEDIN_CHANNEL_ID, TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL_ID, TELEGRAM_INVITE_LINK, TELEGRAM_ADMIN_CHAT_ID } = process.env;

// Cross-promotion into the FB first comment, alongside the real job link — omitted
// when TELEGRAM_INVITE_LINK isn't set. See build-caption.mjs for the IG/LinkedIn
// equivalents (Facebook has no in-body link, so this has to ride the same
// first-comment mechanism as the job link itself).
const fbFirstComment = (sourceUrl) => [
  `Full listing and how to apply:\n${tagLinks(sourceUrl, 'facebook')}`,
  TELEGRAM_INVITE_LINK ? `Join our Telegram for daily fresher job alerts: ${TELEGRAM_INVITE_LINK}` : null,
].filter(Boolean).join('\n\n');
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const slugArg = args.includes('--slug') ? args[args.indexOf('--slug') + 1] : undefined;
const G = 'https://graph.facebook.com/v21.0';

if (!dry && (!META_TOKEN || !FB_PAGE_ID || !IG_USER_ID)) { console.error('missing META_TOKEN / FB_PAGE_ID / IG_USER_ID'); process.exit(1); }

const root = resolve(HERE, '../../..');
const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'inherit' });
const gitOut = (...a) => execFileSync('git', a, { cwd: root }).toString().trim();
const dirty = (...paths) => gitOut('status', '--porcelain', '--', ...paths) !== '';
const push = () => {
  try { git('push'); }
  catch { git('pull', '--rebase', '--autostash', 'origin', 'main'); git('push'); }
};

const today = new Date().toISOString().slice(0, 10);
const due = slugArg
  ? [{ slug: slugArg }]
  : listItems().filter((x) => x.status === 'approved' && (x.date || '9999') <= today).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
if (!due.length) { console.log('nothing approved and due — no post today'); process.exit(0); }

// A listing taken down on soliyog.com after approval 404s in build-image, which used to
// crash the run with the item still `approved` — so it re-failed every day and nothing
// new was scaffolded. Mark it `expired` (committed, like every status) and move on to
// the next approved item. Other fetch errors (5xx, network) still fail the run.
let item;
for (const x of due) {
  const src = readItem(x.slug).front.source_url;
  try { if (src) await fetchJob(src); item = x; break; }
  catch (e) {
    if (!/^HTTP (404|410)\b/.test(e.message)) throw e;
    console.warn(`listing gone (${e.message}) — marking ${x.slug} expired`);
    if (dry) continue;
    const rel = `social/soliyog/queue/${x.slug}.md`;
    setFront(x.slug, 'status', 'expired');
    git('add', rel);
    git('commit', '-m', `post: ${x.slug} -> expired`, '--', rel);
    push();
  }
}
if (!item) { console.log('no approved item with a live listing — no post today'); process.exit(0); }
const slug = item.slug;
const { front } = readItem(slug);
console.log(`posting: ${slug}`);

const mdRel = `social/soliyog/queue/${slug}.md`;
const pngRel = `social/soliyog/queue/assets/${front.date}-${slug}.png`;  // 2160x2700 -> Facebook
const jpgRel = `social/soliyog/queue/assets/${front.date}-${slug}.jpg`;  // 1080x1350 -> Instagram (JPEG only)

// 1. build both images. Last gate before publishing: a poster that fails the layout
// check (job title overlapping the company, content off the canvas) is held, never posted.
const layout = buildImage(slug);
if (!layout.ok) {
  console.error(`poster layout check failed — holding ${slug}, not posting:\n  ${layout.issues.join('\n  ')}`);
  if (!dry) {
    setFront(slug, 'status', 'held');
    git('add', mdRel);
    git('commit', '-m', `post: ${slug} -> held (poster layout check failed)`, '--', mdRel);
    push();
  }
  process.exit(1);
}

// poll each candidate URL until one returns 200 (jsDelivr can lag a fresh commit; raw is the fallback)
async function pickLiveUrl(urls) {
  for (let i = 0; i < 30; i++) {
    for (const u of urls) {
      try { if ((await fetch(u)).ok) return u; } catch { /* keep polling */ }
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.warn('image URL never returned 200 — using', urls.at(-1));
  return urls.at(-1);
}

// Telegram sendPhoto: by URL first (Telegram fetches it), then — if Telegram couldn't
// fetch it (jsDelivr cold cache, 2026-12-01) — by uploading the local JPEG as multipart.
// Network-level errors ("fetch failed", 2026-11-21) retry with backoff; API rejections
// fall through to the next method. Returns the message_id, or throws.
async function sendTelegramPhoto(photoUrl, localPath, caption) {
  const endpoint = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`;
  const methods = [
    () => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: TELEGRAM_CHANNEL_ID, photo: photoUrl, caption }) }),
    () => {
      const fd = new FormData();
      fd.append('chat_id', TELEGRAM_CHANNEL_ID);
      fd.append('caption', caption);
      fd.append('photo', new Blob([readFileSync(localPath)], { type: 'image/jpeg' }), 'poster.jpg');
      return { body: fd };
    },
  ];
  let lastErr;
  for (const [i, make] of methods.entries()) {
    if (i === 1 && !existsSync(localPath)) break;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let tj;
      try {
        tj = await (await fetch(endpoint, { method: 'POST', ...make() })).json();
      } catch (e) {
        lastErr = new Error(`${e.message} (network)`);
        console.warn(`telegram network error (attempt ${attempt}): ${e.message} — retrying in ${attempt * 5}s`);
        await new Promise((r) => setTimeout(r, attempt * 5000));
        continue;
      }
      if (tj.ok) return String(tj.result.message_id);
      lastErr = new Error(tj.description || 'sendPhoto failed');
      console.warn(`telegram ${i === 0 ? 'by-URL' : 'upload'} rejected: ${lastErr.message}`);
      break; // API rejection: no point retrying the same method
    }
  }
  throw lastErr || new Error('sendPhoto failed');
}

// 2. commit + push both images so jsDelivr / raw can serve them, pin the SHA
let fbUrl, igUrl;
if (dry) {
  const b = front.image_url;
  const cdnMain = (p) => `https://cdn.jsdelivr.net/gh/${GH_REPO || 'USER/REPO'}@main/${p}`;
  fbUrl = b || cdnMain(pngRel);
  igUrl = b || cdnMain(jpgRel);
} else {
  if (dirty(pngRel, jpgRel)) {
    git('add', pngRel, jpgRel);
    git('commit', '-m', `post: ${slug} image`, '--', pngRel, jpgRel);
    push();
  }
  const sha = gitOut('rev-parse', 'HEAD');
  const cdn = (p) => `https://cdn.jsdelivr.net/gh/${GH_REPO}@${sha}/${p}`;
  const raw = (p) => `https://raw.githubusercontent.com/${GH_REPO}/${sha}/${p}`;
  fbUrl = await pickLiveUrl([cdn(pngRel), raw(pngRel)]);
  igUrl = await pickLiveUrl([cdn(jpgRel), raw(jpgRel)]);
  setFront(slug, 'image_url', igUrl);
}

const capFB = front.caption_facebook || front.caption_instagram || '';
const capIG = front.caption_instagram || front.caption_facebook || '';
const rawLI = front.caption_linkedin || capFB;
const rawTG = front.caption_telegram || rawLI;
const capLI = tagLinks(rawLI, 'linkedin');
const capTG = tagLinks(rawTG, 'telegram');
// The WhatsApp Channel post is forwarded by hand from the handoff DM.
const capWA = tagLinks(rawTG, 'whatsapp');
console.log(`FB image: ${fbUrl}\nIG image: ${igUrl}`);
if (dry) {
  console.log('\n--- FB /photos ---\n', { url: fbUrl, caption: capFB });
  if (front.source_url) console.log('\n--- FB first comment ---\n', { message: fbFirstComment(front.source_url) });
  console.log('\n--- IG /media ---\n', { image_url: igUrl, caption: capIG });
  const platformsDry = [].concat(front.platforms || ['instagram', 'facebook', 'linkedin', 'telegram']);
  if (platformsDry.includes('linkedin')) {
    console.log('\n--- LinkedIn (Buffer createPost) ---\n', {
      channelId: BUFFER_LINKEDIN_CHANNEL_ID || '(BUFFER_LINKEDIN_CHANNEL_ID not set)',
      image_url: igUrl,
      caption: capLI,
    });
  }
  if (platformsDry.includes('telegram')) {
    console.log('\n--- Telegram (sendPhoto) ---\n', {
      chat_id: TELEGRAM_CHANNEL_ID || '(TELEGRAM_CHANNEL_ID not set)',
      photo: igUrl,
      caption: capTG,
    });
  }
  console.log('\n--- WhatsApp handoff (Telegram DM to admin) ---\n', {
    chat_id: TELEGRAM_ADMIN_CHAT_ID || '(TELEGRAM_ADMIN_CHAT_ID not set — skipped)',
    caption: whatsappCaption(capWA),
  });
  process.exit(0);
}

// write queue-file status AND commit+push it — CI checks out fresh each run, so an
// uncommitted "status: posted" is lost and the item re-posts on the next cron.
const persist = (fields) => {
  for (const [k, v] of Object.entries(fields)) setFront(slug, k, v);
  if (dirty(mdRel)) {
    git('add', mdRel);
    git('commit', '-m', `post: ${slug} -> ${fields.status}`, '--', mdRel);
    push();
  }
};

// Publishing to a Page (and its linked IG account) needs the PAGE access token, not the
// system-user token — the latter gives "(#200) publish_actions ... deprecated" on /photos.
const pageTokenRes = await (await fetch(`${G}/${FB_PAGE_ID}?fields=access_token&access_token=${META_TOKEN}`)).json();
if (pageTokenRes.error || !pageTokenRes.access_token) {
  try { persist({ status: 'failed' }); } catch { /* ignore */ }
  console.error('FAILED: could not get Page access token:', pageTokenRes.error?.message || 'no access_token in response');
  process.exit(1);
}
const PAGE_TOKEN = pageTokenRes.access_token;

const api = async (path, body) => {
  const r = await fetch(`${G}/${path}`, { method: 'POST', body: new URLSearchParams({ ...body, access_token: PAGE_TOKEN }) });
  const j = await r.json();
  if (j.error) throw new Error(`${path}: ${j.error.message}`);
  return j;
};

const platforms = [].concat(front.platforms || ['instagram', 'facebook', 'linkedin', 'telegram']);
// Seed from any post_ids a prior partial failure already recorded, and skip those
// platforms below — a hand-set retry (status back to approved) must not re-post
// a platform that already succeeded. Declared outside the try so the catch block
// can still persist whatever succeeded before a later platform's throw.
const post_ids = front.post_ids ? JSON.parse(front.post_ids) : {};
try {
  if (platforms.includes('facebook') && !post_ids.facebook) {
    const r = await api(`${FB_PAGE_ID}/photos`, { url: fbUrl, caption: capFB });
    post_ids.facebook = r.post_id || r.id;
    console.log('FB ok', post_ids.facebook);
    // Drop the real job link into the first comment — kept out of the caption so FB
    // doesn't down-rank the post for an outbound link in the body. Non-fatal: the
    // post is already live, and this needs the pages_manage_engagement scope.
    if (front.source_url && post_ids.facebook) {
      try {
        const c = await api(`${post_ids.facebook}/comments`, { message: fbFirstComment(front.source_url) });
        console.log('FB first comment ok', c.id);
      } catch (e) {
        console.warn('FB first comment skipped (post is live):', e.message);
      }
    }
  }
  if (platforms.includes('instagram') && !post_ids.instagram) {
    const c = await api(`${IG_USER_ID}/media`, { image_url: igUrl, caption: capIG });
    for (let i = 0; i < 20; i++) {
      const s = await (await fetch(`${G}/${c.id}?fields=status_code&access_token=${PAGE_TOKEN}`)).json();
      if (s.status_code === 'FINISHED') break;
      if (s.status_code === 'ERROR') throw new Error('IG container ERROR');
      await new Promise((r) => setTimeout(r, 3000));
    }
    // IG can report the container FINISHED and still reject the publish with "Media ID
    // is not available" for a few more seconds (hit 2026-10-08). A rejected publish
    // creates nothing, so retrying with backoff can't double-post.
    for (let attempt = 1; ; attempt++) {
      try {
        post_ids.instagram = (await api(`${IG_USER_ID}/media_publish`, { creation_id: c.id })).id;
        break;
      } catch (e) {
        if (attempt >= 6 || !/Media ID is not available|not ready/i.test(e.message)) throw e;
        console.warn(`IG publish not ready (attempt ${attempt}), retrying in ${attempt * 5}s`);
        await new Promise((r) => setTimeout(r, attempt * 5000));
      }
    }
    console.log('IG ok', post_ids.instagram);
  }
  if (platforms.includes('linkedin') && !post_ids.linkedin) {
    if (!BUFFER_TOKEN || !BUFFER_LINKEDIN_CHANNEL_ID) throw new Error('linkedin: missing BUFFER_TOKEN / BUFFER_LINKEDIN_CHANNEL_ID');
    const query = `mutation CreatePost($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess { post { id } }
        ... on MutationError { message }
      }
    }`;
    const variables = { input: {
      text: capLI,
      channelId: BUFFER_LINKEDIN_CHANNEL_ID,
      schedulingType: 'automatic',
      mode: 'shareNow',
      needsApproval: false,
      assets: [{ image: { url: igUrl, metadata: { altText: capLI.split('\n')[0].slice(0, 200) } } }],
    } };
    const br = await fetch('https://api.buffer.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BUFFER_TOKEN}` },
      body: JSON.stringify({ query, variables }),
    });
    const bj = await br.json();
    const result = bj.data?.createPost;
    if (bj.errors?.length || result?.message) throw new Error(`linkedin (Buffer): ${bj.errors?.[0]?.message || result.message}`);
    post_ids.linkedin = result.post.id;
    console.log('LinkedIn (Buffer) ok', post_ids.linkedin);
  }
  if (platforms.includes('telegram') && !post_ids.telegram) {
    // Soft-optional: telegram is a default platform from before the bot/channel existed,
    // so a missing token/channel must not fail FB/IG/LinkedIn too — warn and move on.
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHANNEL_ID) {
      console.warn('telegram: skipped (TELEGRAM_BOT_TOKEN / TELEGRAM_CHANNEL_ID not set)');
    } else {
      // Non-fatal, like a missing token: by now FB/IG/LinkedIn are usually live, and a
      // throw here marks the item `failed`, which also stops next-post from scaffolding
      // — 2026-12-01 a single "failed to get HTTP URL content" stalled the whole queue
      // for four weeks with every run green. So: try the URL, then upload the bytes,
      // then warn and move on with the post marked `posted` (no telegram id).
      try {
        post_ids.telegram = await sendTelegramPhoto(igUrl, resolve(root, jpgRel), capTG);
        console.log('Telegram ok', post_ids.telegram);
      } catch (e) {
        console.warn(`telegram skipped (other platforms are live): ${e.message}`);
      }
    }
  }
  persist({ status: 'posted', posted_at: new Date().toISOString(), post_ids: JSON.stringify(post_ids) });
  // WhatsApp Channel has no posting API — DM the admin the poster + a WhatsApp-formatted
  // caption to paste by hand. After persist, and non-fatal: the post is already live.
  if (TELEGRAM_BOT_TOKEN && TELEGRAM_ADMIN_CHAT_ID) {
    try {
      await sendHandoff({ token: TELEGRAM_BOT_TOKEN, chatId: TELEGRAM_ADMIN_CHAT_ID, imageUrl: igUrl, caption: capWA, slug });
      console.log('WhatsApp handoff sent');
    } catch (e) {
      console.warn('WhatsApp handoff skipped (post is live):', e.message);
    }
  }
  console.log('done');
} catch (e) {
  // mark failed and commit it so CI doesn't retry the same broken item every cron run —
  // but keep whatever platforms already succeeded (post_ids is declared above the try's
  // per-platform blocks, so it holds every id won so far even though the throw happened
  // partway through). A hand-set retry re-reads this file and skips those platforms.
  try { persist({ status: 'failed', post_ids: JSON.stringify(post_ids) }); } catch (ce) { console.error('could not persist failed status:', ce.message); }
  console.error('FAILED:', e.message);
  process.exit(1);
}
