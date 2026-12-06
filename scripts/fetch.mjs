// 매일 초특가 데이터 수집기 — GitHub Actions에서 2시간마다 실행.
// 평소: 골드박스 1 + 카테고리 6 + 키워드 13(돌려가며) = 20회. picks.json 에 상품이 있으면 최대 11회 더.
// 수동 bulk: 키워드 전부 검색(최대 110회 + picks).
// 한도: 검색 1분당 50회, 도달하면 24시간 제한 (파트너스 공식 문서). 호출 간격 3초 = 1분당 최대 20회.
// 키는 GitHub Secrets(COUPANG_ACCESS_KEY / COUPANG_SECRET_KEY)에서만 읽는다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { PICK_SEARCH_CALLS, readPicks, resolvePicks } from './picks.mjs';

const AK = process.env.COUPANG_ACCESS_KEY;
const SK = process.env.COUPANG_SECRET_KEY;
const SUB_ID = process.env.PARTNERS_SUB_ID || 'MAEILDEAL';
const BULK = process.env.BULK === 'true';
if (!AK || !SK) { console.log('키 없음: 건너뜀'); process.exit(0); }

const HOST = 'https://api-gateway.coupang.com';
const BASE = '/v2/providers/affiliate_open_api/apis/openapi/v1/products';
// 로켓프레시 마감세일 페이지 주소(https://www.coupang.com/...). 넣으면 파트너스 링크로 바꿔 deals.json 에 담고
// 앱에 배너가 나온다. 비어 있으면 배너도 없다.
const CLOSING_SALE_URL = process.env.CLOSING_SALE_URL || '';
const DEEPLINK = '/v2/providers/affiliate_open_api/apis/openapi/v1/deeplink';
// 앱 카테고리 키 → 쿠팡 카테고리 ID
const CATS = { food: 1012, living: 1014, kitchen: 1013, appliance: 1016, beauty: 1010, fashion: 1001 };
const LIMIT = 100;            // bestcategories 최대 100 (기본 20)
const MAX_PRICE = 15000;
const QUOTA = { gold: LIMIT, food: LIMIT, living: 30, kitchen: 20, appliance: 10, beauty: 20, fashion: 10 };
const MIN_ITEMS = 30;         // 이보다 적으면 기존 파일 유지
const SEARCH_LIMIT = 10;      // 검색 1회 최대 10개
const PER_RUN = 13;           // 평소 실행당 검색 키워드 수
const MAX_CALLS = BULK ? 110 : 20;
const PICK_EXTRA = PICK_SEARCH_CALLS + 1; // picks 검색 + deeplink 1회
let limit = MAX_CALLS; // picks 가 쓴 만큼 늘려 키워드 검색 몫을 지킨다
const GAP_MS = 3000;
const KEEP_MS = 48 * 3600 * 1000; // 검색 상품 보관 기간
const SLOT_MS = 2 * 3600 * 1000;  // 키워드 순번을 바꾸는 단위(2시간)

// 장보기 키워드(낱개·소용량 위주). 검색은 문구 전체로, 상품명 확인은 첫 단어로 한다.
const KEYWORDS = {
  food: [
    '콩나물', '숙주', '두부 1모', '순두부', '팽이버섯', '새송이버섯', '느타리버섯', '표고버섯', '애호박', '오이',
    '옥수수', '당근', '감자', '고구마', '양파', '대파', '쪽파', '부추', '깻잎', '상추',
    '양배추', '배추', '세척무', '시금치', '청경채', '브로콜리', '파프리카', '피망', '청양고추', '마늘',
    '생강', '토마토', '방울토마토', '바나나', '사과', '감귤', '레몬', '계란', '메추리알', '우유',
    '두유', '요구르트', '요거트', '치즈', '어묵', '맛살', '슬라이스햄', '소시지', '라면', '컵라면',
    '우동', '국수', '당면', '떡볶이떡', '만두', '즉석밥', '도시락김', '참치캔', '김치', '단무지',
    '생수', '탄산수', '식빵', '모닝빵', '과자', '초콜릿', '커피믹스', '녹차', '두부면', '숙주나물',
  ],
  living: [
    '물티슈', '휴지', '키친타월', '수세미', '고무장갑', '행주', '주방세제', '세탁세제', '섬유유연제', '비닐봉투',
    '지퍼백', '위생장갑', '위생백', '쿠킹호일', '종이컵', '나무젓가락', '칫솔', '치약', '비누', '샴푸',
    '면봉', '화장솜', '마스크', '건전지', '쓰레기봉투', '청소포', '락스', '빨래집게', '수건', '일회용수저',
  ],
};
const ALL_WORDS = Object.entries(KEYWORDS).flatMap(([cat, ws]) => ws.map((w) => ({ cat, w })));

const p2 = (n) => String(n).padStart(2, '0');
function signedDate(d = new Date()) {
  return String(d.getUTCFullYear()).slice(2) + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + 'T' +
    p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds()) + 'Z';
}
class LimitError extends Error {}
let calls = 0;
let stopped = false; // 한도 오류가 나면 이후 호출을 모두 막는다
const pool = []; // 이번 실행에서 받은 상품 원본(picks 를 호출 없이 먼저 맞춰 본다)
async function call(path, params, json) {
  if (stopped) throw new LimitError('한도 오류로 중단됨');
  if (calls >= limit) throw new LimitError(`호출 상한 ${limit}회 도달`);
  if (calls > 0) await new Promise((done) => setTimeout(done, GAP_MS));
  calls++;
  const query = new URLSearchParams(params).toString();
  const dt = signedDate();
  const method = json ? 'POST' : 'GET';
  const sig = crypto.createHmac('sha256', SK).update(dt + method + path + query).digest('hex');
  const res = await fetch(`${HOST}${path}${query ? '?' + query : ''}`, {
    method,
    headers: { Authorization: `CEA algorithm=HmacSHA256, access-key=${AK}, signed-date=${dt}, signature=${sig}`, 'Content-Type': 'application/json' },
    body: json ? JSON.stringify(json) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  const msg = `${body.rMessage ?? body.message ?? ''}`;
  if (res.status === 429 || res.status === 403 || /too many|rate limit|호출.{0,10}(초과|제한)/i.test(msg)) {
    stopped = true;
    throw new LimitError(`${path} 한도 오류 ${res.status} ${msg}`);
  }
  if (!res.ok || String(body.rCode ?? '0') !== '0') throw new Error(`${path} ${res.status} ${msg}`);
  // 검색 API는 data.productData, 나머지는 data 가 목록이다
  const list = body.data?.productData ?? body.data;
  if (!Array.isArray(list)) return [];
  pool.push(...list.filter((r) => r?.productId));
  return list;
}
// 더 큰 이미지(512x512)를 먼저 요청하고, 거부되면 기본 크기로 다시 요청
async function get(path, params) {
  try { return await call(path, { ...params, imageSize: '512x512' }); }
  catch (e) { if (e instanceof LimitError) throw e; console.error(`imageSize 거부: ${e.message}`); return call(path, params); }
}
const NOW = new Date().toISOString();
const map = (r, cat) => ({
  id: String(r.productId),
  name: r.productName,
  price: Number(r.productPrice) || 0,
  image: r.productImage,
  url: r.productUrl,
  isRocket: !!r.isRocket,
  isRocketFresh: r.categoryName === '로켓프레시' || String(r.productName).startsWith('[로켓프레시]'),
  isFreeShipping: !!r.isFreeShipping,
  cat,
  categoryName: r.categoryName,
  ...(r.originalPrice ? { originalPrice: Number(r.originalPrice) } : {}),
  ...(r.discountRate ? { discountRate: Number(r.discountRate) } : {}),
  ...(Number(r.rank) > 0 ? { rank: Number(r.rank) } : {}),
  fetchedAt: NOW,
});

const items = [];
const seen = new Set();
const over = new Set(); // 이번에 받은 값이 상한을 넘은 상품: 이전 값도 버린다
const count = {};
// 가격 낮은 순으로 정렬한 뒤 quota만큼 남긴다
const add = (list, cat, quota = QUOTA[cat], source) => [...list].sort((a, b) => Number(a.productPrice) - Number(b.productPrice)).forEach((r) => {
  const p = map(r, cat);
  if (!p.id || !p.url || !p.image || !p.price || seen.has(p.id)) return;
  // 숙박·레저 이용권 같은 여행 상품은 빼낸다
  if (/투어|여행|항공|숙박/.test(p.categoryName || '') || /travel/i.test(p.image)) return;
  // 골드박스(오늘의 특가)는 가격 제한 없이 전부 담는다
  if (cat !== 'gold' && p.price > MAX_PRICE) { over.add(p.id); return; }
  if ((count[cat] ?? 0) >= quota) return;
  if (source) p.source = source;
  count[cat] = (count[cat] ?? 0) + 1;
  seen.add(p.id); items.push(p);
});

let fails = 0;
try { const gb = await get(`${BASE}/goldbox`, { subId: SUB_ID }); console.log(`골드박스 원본 ${gb.length}개, 필드: ${Object.keys(gb[0] || {}).join(',')}`); add(gb, 'gold', QUOTA.gold, 'goldbox'); } catch (e) { fails++; console.error(e.message); }
for (const [cat, id] of Object.entries(CATS)) {
  if (stopped) break;
  let list = null;
  for (const lim of [LIMIT, 20]) { // limit 100을 거부하면 20으로 한 번 더
    try { list = await get(`${BASE}/bestcategories/${id}`, { limit: String(lim), subId: SUB_ID }); break; }
    catch (e) { console.error(`limit ${lim}: ${e.message}`); if (e instanceof LimitError) break; }
  }
  if (list) add(list, cat); else fails++;
}

// 마감세일 배너 링크: 같은 주소로 이미 만든 것이 있으면 다시 호출하지 않는다
let links;
if (CLOSING_SALE_URL && !stopped) {
  try {
    const prev = JSON.parse(fs.readFileSync('deals.json', 'utf8')).links;
    if (prev?.closingSaleSource === CLOSING_SALE_URL) links = prev;
  } catch { /* 이전 파일 없음 */ }
  if (!links) {
    try {
      const [made] = await call(DEEPLINK, {}, { coupangUrls: [CLOSING_SALE_URL], subId: SUB_ID });
      if (made?.shortenUrl) links = { closingSale: made.shortenUrl, closingSaleSource: CLOSING_SALE_URL };
    } catch (e) { fails++; console.error(`deeplink: ${e.message}`); }
  }
}

// 이건 꼭 사세요: 저장소의 picks.json (사장님이 직접 편집)
const warn = (m) => console.log(`::warning::${m}`); // Actions 화면에 노란 경고로 보인다
let picks = [];
const wanted = fs.existsSync('picks.json') ? readPicks(fs.readFileSync('picks.json', 'utf8'), warn) : [];
if (wanted.length > 0 && !stopped) {
  let prev = [];
  try { prev = JSON.parse(fs.readFileSync('deals.json', 'utf8')).picks ?? []; } catch { /* 이전 파일 없음 */ }
  const before = calls;
  limit += PICK_EXTRA;
  try {
    picks = await resolvePicks({
      picks: wanted, pool, prev, now: NOW, warn,
      search: async (keyword) => {
        try { return await call(`${BASE}/search`, { keyword, limit: String(SEARCH_LIMIT), subId: SUB_ID, imageSize: '512x512' }); }
        catch (e) { if (e instanceof LimitError) throw e; fails++; console.error(`picks 검색(${keyword}): ${e.message}`); return []; }
      },
      deeplink: async (coupangUrls) => {
        try { return await call(DEEPLINK, {}, { coupangUrls, subId: SUB_ID }); }
        catch (e) { if (e instanceof LimitError) throw e; fails++; console.error(`picks deeplink: ${e.message}`); return []; }
      },
    });
  } catch (e) { fails++; console.error(`picks: ${e.message}`); }
  limit = MAX_CALLS + (calls - before);
  console.log(`picks ${picks.length}/${wanted.length}개`);
}

// 키워드 검색: bulk면 전부, 평소엔 2시간 단위 순번으로 13개
let words = ALL_WORDS;
if (!BULK) {
  const start = (Math.floor(Date.now() / SLOT_MS) * PER_RUN) % ALL_WORDS.length;
  words = Array.from({ length: Math.min(PER_RUN, ALL_WORDS.length) }, (_, i) => ALL_WORDS[(start + i) % ALL_WORDS.length]);
}
words = words.slice(0, Math.max(0, limit - calls)); // 호출 상한 안에서만
let found = 0, searched = 0;
for (const { cat, w } of words) {
  const key = w.split(' ')[0];
  const before = items.length;
  try {
    const list = await call(`${BASE}/search`, { keyword: w, limit: String(SEARCH_LIMIT), subId: SUB_ID, imageSize: '512x512' });
    add(list.filter((r) => String(r.productName).includes(key)), cat, Infinity, 'search');
    searched++;
  } catch (e) {
    fails++;
    console.error(`검색 중단(${w}): ${e.message}`);
    break; // 한도·오류가 나면 남은 검색은 하지 않는다
  }
  found += items.length - before;
}

// 한도 오류면 파일을 새로 쓰지 않고 기존 결과를 그대로 둔다
if (stopped) { console.error(`한도 오류: 호출 ${calls}회에서 중단, 기존 파일 유지`); process.exit(1); }
// 이번에 받은 것만으로 판단한다(이전 검색 상품으로 채워지면 수집 실패가 가려진다)
if (items.length < MIN_ITEMS) { console.error(`상품 ${items.length}개뿐: 기존 파일 유지`); process.exit(1); }

// 이전 검색 상품 중 48시간이 안 지난 것은 유지(이번에 다시 받은 상품은 새 값 우선)
let kept = 0;
try {
  const old = JSON.parse(fs.readFileSync('deals.json', 'utf8'));
  for (const p of old.items ?? []) {
    if (p.source !== 'search' || seen.has(p.id) || over.has(p.id)) continue;
    const at = Date.parse(p.fetchedAt || old.fetchedAt || 0);
    if (!(Date.now() - at < KEEP_MS) || p.price > MAX_PRICE) continue;
    seen.add(p.id); items.push({ ...p, fetchedAt: new Date(at).toISOString() }); kept++;
  }
} catch (e) { console.error(`기존 파일 읽기 실패: ${e.message}`); }

// 키워드 검색은 키워드 묶음(생활 등)으로 담겨 샴푸·수세미가 생활에 섞인다. 쿠팡 분류명으로 앱 탭을 다시 정한다
const RECAT = { '뷰티': 'beauty', '주방용품': 'kitchen', '가전디지털': 'appliance' };
for (const p of items) if (p.source === 'search' && RECAT[p.categoryName]) p.cat = RECAT[p.categoryName];

// 검색 API 이미지는 광고 추적용 경유 주소(ads-partners.coupang.com/image1/…: 302, 캐시 금지, 쿠키)다.
// 폰 WebView에서 늦거나 안 뜰 수 있어, 경유 주소가 가리키는 쿠팡 CDN 주소로 바꿔 담는다(실패하면 그대로 둔다)
const VIA = /^https:\/\/ads-partners\.coupang\.com\/image1\//;
const CDN = /^https:\/\/[a-z0-9-]+\.coupangcdn\.com\/thumbnails\//; // 상품 썸네일만(잘못된 경유 주소는 /image/affiliate/ 기본 배너로 넘어간다)
const IMG_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; maeil-deal-data)', Accept: 'image/*' };
const IMG_TIMEOUT = 8000;
const IMG_CONCURRENCY = 10;
const drop = (res) => { try { res.body?.cancel().catch(() => {}); } catch { /* 본문 없음 */ } };
// 1) HEAD 로 Location 읽기 → 2) 거부되면 GET(redirect: manual) → 3) 그래도 없으면 따라간 뒤 최종 주소(res.url).
// CDN 주소를 못 얻으면 원래 주소를 그대로 둔다
async function directImage(url) {
  for (const method of ['HEAD', 'GET']) {
    try {
      const res = await fetch(url, { method, redirect: 'manual', headers: IMG_HEADERS, signal: AbortSignal.timeout(IMG_TIMEOUT) });
      drop(res);
      const to = res.headers.get('location') || '';
      if (CDN.test(to)) return to;
    } catch { /* 다음 방법 */ }
  }
  try {
    const res = await fetch(url, { headers: IMG_HEADERS, signal: AbortSignal.timeout(IMG_TIMEOUT) });
    drop(res);
    if (res.ok && CDN.test(res.url)) return res.url;
  } catch { /* 원래 주소 유지 */ }
  return url;
}
// 동시에 최대 IMG_CONCURRENCY 개
async function resolveImages(list) {
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const p = list[next++];
      p.image = await directImage(p.image);
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMG_CONCURRENCY, list.length) }, worker));
}
const via = [...items, ...picks].filter((p) => VIA.test(p.image ?? ''));
await resolveImages(via);
console.log(`이미지 경유 주소 ${via.length}개 중 ${via.filter((p) => !VIA.test(p.image)).length}개를 CDN 주소로 바꿈`);

fs.writeFileSync('deals.json', JSON.stringify({ version: 1, fetchedAt: NOW, source: 'live', links, items, picks }));
console.log(`저장: ${items.length}개 (검색 새로 ${found}개, 유지 ${kept}개, 키워드 ${searched}/${words.length}), 호출 ${calls}회, 실패 ${fails}건${BULK ? ', bulk' : ''}`, JSON.stringify(count));
