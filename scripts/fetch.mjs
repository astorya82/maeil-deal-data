// 매일 초특가 데이터 수집기 — GitHub Actions에서 2시간마다 1회 실행.
// 쿠팡 파트너스 API 호출: 골드박스 1 + 카테고리 6 = 실행당 7회 (시간당 약 3.5회).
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
const CATS = { food: 1012, living: 1014, kitchen: 1013, appliance: 1016, beauty: 1010, fashion: 1001 };
const LIMIT = 20;

const p2 = (n) => String(n).padStart(2, '0');
function signedDate(d = new Date()) {
  return String(d.getUTCFullYear()).slice(2) + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + 'T' +
    p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds()) + 'Z';
}
async function call(path, params) {
  const query = new URLSearchParams(params).toString();
  const dt = signedDate();
  const sig = crypto.createHmac('sha256', SK).update(dt + 'GET' + path + query).digest('hex');
  const res = await fetch(`${HOST}${path}${query ? '?' + query : ''}`, {
    headers: { Authorization: `CEA algorithm=HmacSHA256, access-key=${AK}, signed-date=${dt}, signature=${sig}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || String(body.rCode ?? '0') !== '0') throw new Error(`${path} ${res.status} ${body.rMessage ?? ''}`);
  return Array.isArray(body.data) ? body.data : [];
}
const map = (r, cat) => ({
  id: String(r.productId),
  name: r.productName,
  price: Number(r.productPrice) || 0,
  image: r.productImage,
  url: r.productUrl,
  isRocket: !!r.isRocket,
  isFreeShipping: !!r.isFreeShipping,
  cat,
  categoryName: r.categoryName,
});

const items = [];
const seen = new Set();
const add = (list, cat) => list.forEach((r) => {
  const p = map(r, cat);
  if (!p.id || !p.url || !p.image || !p.price || seen.has(p.id)) return;
  // 숙박·레저 이용권 같은 여행 상품은 특가 목록에서 뺀다
  if (/투어|여행|항공|숙박/.test(p.categoryName || '') || /travel/i.test(p.image)) return;
  seen.add(p.id); items.push(p);
});
let fails = 0;
try { add(await call(`${BASE}/goldbox`, { subId: SUB_ID }), 'gold'); } catch (e) { fails++; console.error(e.message); }
for (const [cat, id] of Object.entries(CATS)) {
  try { add(await call(`${BASE}/bestcategories/${id}`, { limit: String(LIMIT), subId: SUB_ID }), cat); }
  catch (e) { fails++; console.error(e.message); }
}
if (items.length < 10) { console.error(`상품 ${items.length}개뿐: 기존 파일 유지`); process.exit(fails ? 1 : 0); }
fs.writeFileSync('deals.json', JSON.stringify({ version: 1, fetchedAt: new Date().toISOString(), source: 'live', items }));
console.log(`저장: ${items.length}개, 실패 ${fails}건`);
