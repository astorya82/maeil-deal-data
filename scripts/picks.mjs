// "이건 꼭 사세요": 사장님이 picks.json 에 직접 적은 상품을 파트너스 API 값으로 채운다.
// 쿠팡 페이지에는 접속하지 않는다. 주소 글자에서 번호만 읽고, 나머지는 API 응답만 쓴다.
export const MAX_PICKS = 10;        // 화면에 올리는 최대 개수
export const PICK_SEARCH_CALLS = 10; // 실행 한 번에 picks 검색에 쓰는 최대 호출 수
const TERMS_PER_PICK = 2;

/** 쿠팡 상품 주소에서 번호를 뽑는다. 단축 주소(link.coupang.com/a/...)는 번호가 없어 null */
export function parsePickUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !/(^|\.)coupang\.com$/.test(u.hostname)) return null;
  const id = u.pathname.match(/^\/(?:vp|vm)\/products\/(\d+)/)?.[1]
    ?? (u.hostname === 'link.coupang.com' ? u.searchParams.get('pageKey') : null);
  if (!id || !/^\d+$/.test(id)) return null;
  const num = (k) => (/^\d+$/.test(u.searchParams.get(k) ?? '') ? u.searchParams.get(k) : null);
  const itemId = num('itemId');
  const vendorItemId = num('vendorItemId');
  // deeplink 에 넘길 깨끗한 주소(남의 추적값은 버린다)
  const query = new URLSearchParams({ ...(itemId && { itemId }), ...(vendorItemId && { vendorItemId }) }).toString();
  return {
    id,
    itemId,
    q: u.searchParams.get('q')?.trim() || null,
    clean: `https://www.coupang.com/vp/products/${id}${query ? `?${query}` : ''}`,
  };
}

/** picks.json 글을 읽는다. 잘못 적은 줄은 건너뛰고 이유를 warn 으로 알린다 */
export function readPicks(text, warn = () => {}) {
  let list;
  try { list = JSON.parse(text.replace(/^﻿/, '')); }
  catch (e) { warn(`picks.json 형식 오류: ${e.message}`); return []; }
  if (!Array.isArray(list)) { warn('picks.json 은 [ ] 목록이어야 합니다'); return []; }
  const out = [];
  const seen = new Set();
  for (const row of list) {
    const parsed = parsePickUrl(row?.url);
    if (!parsed) { warn(`상품 번호를 읽을 수 없는 주소: ${row?.url}`); continue; }
    if (seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push({
      ...parsed,
      comment: String(row.comment ?? '').trim(),
      addedAt: String(row.addedAt ?? ''),
      keyword: String(row.keyword ?? '').trim() || null,
    });
  }
  out.sort((a, b) => b.addedAt.localeCompare(a.addedAt)); // 최근에 넣은 것 먼저
  if (out.length > MAX_PICKS) warn(`picks 는 ${MAX_PICKS}개까지만 올립니다`);
  return out.slice(0, MAX_PICKS);
}

/** 같은 productId 후보 중에서 주소의 옵션(itemId)과 같은 것을 먼저 고른다 */
export function chooseMatch(rows, pick) {
  const same = rows.filter((r) => String(r.productId) === pick.id && r.productName && r.productImage && Number(r.productPrice) > 0);
  const option = pick.itemId && same.find((r) => new RegExp(`[?&]itemId=${pick.itemId}(&|$)`).test(r.productUrl ?? ''));
  return option || same[0] || null;
}

/** 검색어 후보: 직접 적은 keyword → 주소에 남은 검색어(q) → 상품 번호 */
export const searchTerms = (pick) => [...new Set([pick.keyword, pick.q, pick.id].filter(Boolean))].slice(0, TERMS_PER_PICK);

/**
 * picks 를 완성한다. 상품을 못 찾거나 수수료 링크를 못 만들면 뺀다.
 * pool: 이번 실행에서 이미 받은 API 상품들(호출 없이 먼저 맞춰 본다)
 * prev: 이전 deals.json 의 picks (같은 주소의 수수료 링크는 다시 만들지 않는다)
 */
export async function resolvePicks({ picks, pool, prev = [], search, deeplink, now, warn = () => {} }) {
  let used = 0;
  const found = [];
  for (const pick of picks) {
    let row = chooseMatch(pool, pick);
    for (const term of searchTerms(pick)) {
      if (row || used >= PICK_SEARCH_CALLS) break;
      used++;
      row = chooseMatch(await search(term), pick);
    }
    if (row) found.push({ pick, row });
    else warn(`파트너스 검색에서 못 찾아 제외: ${pick.clean}`);
  }

  const links = new Map(prev.filter((p) => p.sourceUrl && p.url).map((p) => [p.sourceUrl, p.url]));
  const need = found.map((f) => f.pick.clean).filter((url) => !links.has(url));
  if (need.length > 0) {
    const made = await deeplink(need);
    made.forEach((m, i) => { if (m?.shortenUrl) links.set(m.originalUrl ?? need[i], m.shortenUrl); });
  }

  return found.filter(({ pick }) => {
    if (links.has(pick.clean)) return true;
    warn(`수수료 링크를 못 만들어 제외: ${pick.clean}`);
    return false;
  }).map(({ pick, row }) => ({
    id: pick.id,
    name: row.productName,
    price: Number(row.productPrice),
    image: row.productImage,
    url: links.get(pick.clean),
    sourceUrl: pick.clean,
    isRocket: !!row.isRocket,
    isRocketFresh: row.categoryName === '로켓프레시' || String(row.productName).startsWith('[로켓프레시]'),
    isFreeShipping: !!row.isFreeShipping,
    categoryName: row.categoryName,
    comment: pick.comment,
    addedAt: pick.addedAt,
    fetchedAt: now,
  }));
}
