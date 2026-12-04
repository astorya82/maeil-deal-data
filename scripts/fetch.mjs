// 매일 초특가 데이터 수집기 — GitHub Actions에서 2시간마다 1회 실행.
// 쿠팡 파트너스 API 호출: 골드박스 1 + 카테고리 4 + 키워드 검색 15 = 실행당 20회 (재시도 포함 20회를 넘지 않는다).
// 키는 GitHub Secrets(COUPANG_ACCESS_KEY / COUPANG_SECRET_KEY)에서만 읽는다.
import crypto from 'node:crypto';
import fs from 'node:fs';

const AK = process.env.COUPANG_ACCESS_KEY;
const SK = process.env.COUPANG_SECRET_KEY;
const SUB_ID = process.env.PARTNERS_SUB_ID || 'MAEILDEAL';
if (!AK || !SK) { console.log('키 없음: 건너뜀'); process.exit(0); }

const HOST = 'https://api-gateway.coupang.com';
const BASE = '/v2/providers/affiliate_open_api/apis/openapi/v1/products';
// 앱 카테고리 키 → 쿠팡 카테고리 ID
const CATS = { food: 1012, living: 1014, kitchen: 1013, beauty: 1010 };
// 카테고리당 요청 개수. bestcategories의 최대값 100 (기본 20)
const LIMIT = 100;
const MAX_PRICE = 10000;
// 파일에 담을 카테고리별 최대 개수(싼 것부터). 식품은 받은 만큼 전부
const QUOTA = { gold: 5, food: LIMIT, living: 30, kitchen: 20, beauty: 20 };
// 이보다 적게 남으면 새로 쓰지 않고 기존 파일을 유지한다
const MIN_ITEMS = 30;
// 장보기 키워드 검색(products/search). 상품명에 키워드가 있는 것만 아래 분류로 담고 source:'search'를 붙인다.
// 한도: 1분당 50회, 도달하면 24시간 제한 (파트너스 공식 문서 확인)
const KEYWORDS = {
  food: ['콩나물', '두부', '숙주', '팽이버섯', '애호박', '대파', '양파', '깻잎', '계란', '우유', '라면'],
  living: ['물티슈', '수세미', '키친타월', '주방세제'],
};
const SEARCH_LIMIT = 10;
// 실행당 총 호출 상한(재시도 포함)과 호출 사이 간격
const MAX_CALLS = 20;
const GAP_MS = 3000;

const p2 = (n) => String(n).padStart(2, '0');
function signedDate(d = new Date()) {
  return String(d.getUTCFullYear()).slice(2) + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + 'T' +
    p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds()) + 'Z';
}
let calls = 0;
async function call(path, params) {
  if (calls >= MAX_CALLS) throw new Error(`${path} 호출 상한 ${MAX_CALLS}회 도달: 건너뜀`);
  if (calls > 0) await new Promise((done) => setTimeout(done, GAP_MS));
  calls++;
  const query = new URLSearchParams(params).toString();
  const dt = signedDate();
  const sig = crypto.createHmac('sha256', SK).update(dt + 'GET' + path + query).digest('hex');
  const res = await fetch(`${HOST}${path}${query ? '?' + query : ''}`, {
    headers: { Authorization: `CEA algorithm=HmacSHA256, access-key=${AK}, signed-date=${dt}, signature=${sig}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || String(body.rCode ?? '0') !== '0') throw new Error(`${path} ${res.status} ${body.rMessage ?? ''}`);
  // 검색 API는 data.productData, 나머지는 data 가 목록이다
  const list = body.data?.productData ?? body.data;
  return Array.isArray(list) ? list : [];
}
// 더 큰 이미지(512x512)를 먼저 요청하고, 거부되면 기본 크기로 다시 요청
async function get(path, params) {
  try { return await call(path, { ...params, imageSize: '512x512' }); }
  catch (e) { console.error(`imageSize 거부: ${e.message}`); return call(path, params); }
}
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
});

const items = [];
const seen = new Set();
const count = {};
// 가격 낮은 순으로 정렬한 뒤 QUOTA만큼 남긴다
const add = (list, cat, quota = QUOTA[cat], source) => [...list].sort((a, b) => Number(a.productPrice) - Number(b.productPrice)).forEach((r) => {
  const p = map(r, cat);
  if (!p.id || !p.url || !p.image || !p.price || seen.has(p.id)) return;
  // 숙박·레저 이용권 같은 여행 상품은 특가 목록에서 뺀다
  if (/투어|여행|항공|숙박/.test(p.categoryName || '') || /travel/i.test(p.image)) return;
  if (p.price > MAX_PRICE || (count[cat] ?? 0) >= quota) return;
  if (source) p.source = source;
  count[cat] = (count[cat] ?? 0) + 1;
  seen.add(p.id); items.push(p);
});
let fails = 0;
try { add(await get(`${BASE}/goldbox`, { subId: SUB_ID }), 'gold'); } catch (e) { fails++; console.error(e.message); }
for (const [cat, id] of Object.entries(CATS)) {
  // limit 100을 거부하면 기존 값 20으로 한 번 더 시도
  let list = null;
  for (const lim of [LIMIT, 20]) {
    try { list = await get(`${BASE}/bestcategories/${id}`, { limit: String(lim), subId: SUB_ID }); break; }
    catch (e) { console.error(`limit ${lim}: ${e.message}`); }
  }
  if (list) add(list, cat); else fails++;
}
// 키워드 검색. 한 번이라도 실패하면(한도 초과 등) 남은 검색은 하지 않는다
let found = 0;
search: for (const [cat, words] of Object.entries(KEYWORDS)) {
  for (const keyword of words) {
    const before = items.length;
    try {
      const list = await call(`${BASE}/search`, { keyword, limit: String(SEARCH_LIMIT), subId: SUB_ID, imageSize: '512x512' });
      add(list.filter((r) => String(r.productName).includes(keyword)), cat, Infinity, 'search');
    } catch (e) {
      fails++;
      console.error(`검색 중단(${keyword}): ${e.message}`);
      break search;
    }
    found += items.length - before;
  }
}
if (items.length < MIN_ITEMS) { console.error(`상품 ${items.length}개뿐: 기존 파일 유지`); process.exit(1); }
fs.writeFileSync('deals.json', JSON.stringify({ version: 1, fetchedAt: new Date().toISOString(), source: 'live', items }));
console.log(`저장: ${items.length}개(검색 ${found}개), 호출 ${calls}회, 실패 ${fails}건`, JSON.stringify(count));
