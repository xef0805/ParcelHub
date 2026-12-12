// 仅在淘宝待取网页中沿用官方刷新参数，并确认本轮清单查询已完成。
// 不发起额外接口调用；仅移除本页官方首屏快照，不改登录信息。
(() => {
  if (location.hostname !== 'pages-fast.m.taobao.com'
      || location.pathname !== '/wow/z/uniapp/1100333/last-mile-fe/m-end-school-tab/home'
      || window.__tutuTaobaoFreshness) return;
  const listAPI = 'mtop.cainiao.pickup.plus.querymultistapackages4xy';
  const pending = new Set();
  const installed = new WeakSet();
  let serial = 0, outcome = 'waiting', completedAt = 0;
  let manifest = null;
  let products = new Map();
  let removedSnapshot = false;
  const nameLabel = /^(?:商品(?:名称|名|标题)?|宝贝(?:名称|名|标题)?)[：:]\s*/;
  const nameType = /^(?:PRODUCT|ITEM|GOODS)_(?:NAME|TITLE)$/i;
  const cleanText = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  const uniqueValue = values => {
    const unique = [...new Set(values.filter(Boolean))];
    return unique.length === 1 ? unique[0] : undefined;
  };
  function discardPageSnapshot() {
    // 官方 FCC 把旧 DOM 盖在实时页面上，原本依赖 jstracker.fsp 才移除。
    const snapshot = document.getElementById?.('fcc-snapshot-placeholder');
    if (snapshot) { snapshot.remove(); removedSnapshot = true; }
    try {
      // 当前官方首页 Gft 未传 version，缓存键为 fcc-cache-- + pathname。
      window.localStorage?.removeItem('fcc-cache--' + location.pathname);
    } catch { /* 存储不可用不影响官方请求或清单读取。 */ }
  }
  function livePage() {
    discardPageSnapshot();
    return document.getElementById?.('ice-container') || document.body;
  }
  function pageText() {
    // 即使实时主体尚为空，也不回退读取主体外的旧快照。
    return livePage()?.innerText || '';
  }
  discardPageSnapshot();
  document.addEventListener('DOMContentLoaded', discardPageSnapshot);
  const tabs = ['PENDING_PICKUP', 'TRACKING', 'SIGNED', 'RETURNED'];
  const read = () => ({
    state: pending.size || (outcome === 'ready' && Date.now() - completedAt < 500) ? 'loading' : outcome,
    serial, completedAt, manifest, removedSnapshot
  });
  function productImage(value) {
    if (typeof value !== 'string' || value.length > 2048) return;
    try {
      const image = new URL(value.startsWith('//') ? 'https:' + value : value);
      // 承运商标记和页面装饰图不走商家上传图片路径。
      if (image.protocol === 'https:' && !image.username && !image.password && !image.port
          && /^[a-z0-9]+\.alicdn\.com$/.test(image.hostname)
          && /^\/(?:bao\/uploaded\/)?(?:i[1-4]\/){1,2}\d{5,}\/[a-z\d_.!,%-]+\.(?:jpe?g|png|webp|avif)(?:_[a-z\d_.!-]+)?$/i.test(image.pathname)) {
        return image.origin + image.pathname;
      }
    } catch { /* 图片缺失不影响同步。 */ }
  }

  function productName(lines, number, hasProductImage) {
    const explicitlyNamed = lines.map(line => {
      const value = cleanText(line.text);
      return nameType.test(line.type ?? '') || nameLabel.test(value) ? value.replace(nameLabel, '') : '';
    });
    if (explicitlyNamed.some(Boolean)) return uniqueValue(explicitlyNamed);
    if (!hasProductImage) return;
    const descriptions = lines.filter(line => line.description).map(line => cleanText(line.text)).filter(value =>
      value.length >= 4 && /\p{L}/u.test(value) && !value.toUpperCase().includes(number)
      && !/取件|待取|包裹|驿站|快递|站点|物流|到站|已到|入库|出库|派送|运输|签收|代收|配送|联系|电话|手机|运单|收件|寄件|地址|楼栋|号楼|货架|柜机|门店|剩余|尾号|隐私|查询|查看|超时|保管|通知|[*＊•]|^\d|\d{6,}|^[A-Z0-9]{1,4}-[A-Z0-9]{1,4}-[A-Z0-9]{1,12}$/i.test(value));
    return uniqueValue(descriptions);
  }

  function pickupProducts(pendingGroups, legacyGroups) {
    const array = value => Array.isArray(value) ? value : [];
    // 官方待取分组的包裹卡片；同页推荐商品不在这些分组中。
    const rows = Array.isArray(pendingGroups) ? pendingGroups.flatMap(group => array(group?.stationGroup).flatMap(part => {
      if (part?.componentCode === 'groupList') return array(part.data?.groupList).flatMap(group => array(group?.packageList));
      return ['packageList', 'smartPackageList', 'cabinetOpen'].includes(part?.componentCode) ? array(part.data?.packageList) : [];
    })) : array(legacyGroups).flatMap(group => array(group?.certainPkgList));
    const result = new Map();
    for (const row of rows) {
      const number = typeof row?.waybillNo === 'string' ? row.waybillNo.trim().toUpperCase() : '';
      if (!/^[A-Z0-9]{6,40}$/.test(number)) continue;
      if (result.has(number)) { result.set(number, null); continue; }
      const image = productImage(row.picUrl);
      const descriptions = [...array(row.secondLine), ...array(row.thirdLine)].map(line => ({...line, description: true}));
      const firstLine = array(row.firstLine).filter(Boolean);
      const title = productName([...firstLine, ...descriptions], number, image);
      result.set(number, {title, image});
    }
    return result;
  }

  function visibleCards() {
    const cards = new Map();
    for (const card of livePage()?.querySelectorAll?.('[id^="package-"]') ?? []) {
      if (!card.getClientRects().length || card.closest('[hidden], [aria-hidden="true"]')) continue;
      const number = card.id.slice('package-'.length).toUpperCase();
      cards.set(number, cards.has(number) ? null : card);
    }
    return cards;
  }

  function responsiveImage(srcset) {
    // 淘宝图片组件可能先设置 srcset，src 仍是占位图。仅接受同一商品图的不同尺寸。
    if (!srcset) return;
    const urls = srcset.split(/,\s+/).map(item => productImage(item.trim().split(/\s+/)[0]));
    if (urls.some(url => !url)) return;
    const original = uniqueValue(urls.map(url => url.replace(/(\.(?:jpe?g|png|webp|avif))_.+$/i, '$1')));
    if (original) return urls[0];
  }

  function cardProducts(card, parcel, number, responseImage) {
    const text = card.innerText || '';
    const rows = text.split(/\r?\n/).map(line => line.trim());
    if (!parcel.pickupCode || !rows.some(line => line.replace(/^取件码\s*[:：]?\s*/, '') === parcel.pickupCode)) return;
    // 查找与运单和取件码对应的卡片内部图片，不读取推荐列表或详情弹窗。
    const images = [...card.querySelectorAll('img')].filter(image => image.getClientRects().length
      && !image.closest('[hidden], [aria-hidden="true"]'));
    const thumbnails = images.map(element => ({
      url: productImage(element.currentSrc) || productImage(element.getAttribute('src'))
        || productImage(element.getAttribute('data-src')) || responsiveImage(element.getAttribute('srcset')),
      alt: element.getAttribute('alt')
    }));
    const image = uniqueValue(thumbnails.map(thumbnail => thumbnail.url));
    const descriptionNodes = '[class*="subLineText--"], [class*="bottomLine--"]';
    const descriptions = [...card.querySelectorAll(descriptionNodes)]
      .filter(line => line.getClientRects().length && !line.closest('[hidden], [aria-hidden="true"]'))
      .flatMap(line => line.innerText?.split(/\r?\n/) ?? []);
    if (image) descriptions.push(...thumbnails.filter(thumbnail => thumbnail.url === image && !/^(?:商品|宝贝)?(?:图片|图|缩略图)$/.test(thumbnail.alt ?? ''))
      .map(thumbnail => thumbnail.alt));
    const labels = rows.filter(line => nameLabel.test(line));
    const lines = [...descriptions.map(text => ({text, description: true})), ...labels.map(text => ({text}))];
    const waiting = !image && !responseImage && images.some(element => element.complete === false
      || (element.naturalWidth === 2 && element.naturalHeight === 2));
    return {image, title: productName(lines, number, image || responseImage), waiting};
  }

  function attachProducts(snapshot, counts) {
    if (snapshot.state !== 'ready' || !snapshot.parcels.length) return snapshot;
    const cards = visibleCards();
    if (counts) Object.assign(counts, {cardMatches: 0, responseMatches: 0, waitingForImage: 0});
    if (!cards.size && !products.size) return snapshot;
    const numbers = snapshot.parcels.map(parcel => parcel.trackingNumber.toUpperCase());
    let enriched = false, waiting = false;
    const parcels = snapshot.parcels.map((parcel, index) => {
      const number = numbers[index];
      if (numbers.indexOf(number) !== numbers.lastIndexOf(number)) return parcel;
      const card = cards.get(number);
      const response = products.get(number);
      const visible = card && cardProducts(card, parcel, number, response?.image);
      if (counts) {
        if (visible) counts.cardMatches++;
        if (response) counts.responseMatches++;
        if (visible?.waiting) counts.waitingForImage++;
      }
      if (visible?.waiting) waiting = true;
      const title = visible?.title ?? response?.title;
      const image = visible?.image ?? response?.image;
      if (!title && !image) return parcel;
      enriched = true;
      return {...parcel, ...(title ? {productTitle: Array.from(title).slice(0, 180).join('')} : {}),
        ...(image ? {productImageURL: image} : {})};
    });
    // 现有读取每 750ms 复查一次。只在首轮遇到加载中的图时多等一次，不重新请求淘宝。
    if (waiting && Date.now() - completedAt < 1250) {
      return {state: 'loading', message: '正在读取…', parcels: [], expectedCount: null, readAt: snapshot.readAt};
    }
    return enriched ? {...snapshot, parcels} : snapshot;
  }

  function verify(snapshot, counts) {
    if (snapshot.state === 'login_required') return snapshot;
    discardPageSnapshot();
    const query = read();
    const count = query.manifest?.pendingCount;
    const countMismatch = Number.isInteger(count)
      && ((snapshot.state === 'ready' && snapshot.expectedCount !== count)
        || (snapshot.state === 'filtered_empty' && count > 0));
    const knownManifest = query.manifest?.fullList === true && (query.manifest.schema === 'components'
      ? query.manifest.activeTab === 'PENDING_PICKUP'
      : query.manifest.schema === 'legacy' && Number.isInteger(query.manifest.legacyPackageCount));
    // 当次接口明确返回零件且待取分组为空，旧 DOM 不应阻止空清单确认。
    // 保留原生两次独立读取确认，接口失败、缺组或组数矛盾不能走此分支。
    const pageAllowsEmpty = snapshot.state !== 'error' || snapshot.retryable === true;
    if (query.state === 'ready' && knownManifest && query.manifest.responseEmpty && pageAllowsEmpty) {
      return {state: 'filtered_empty', message: '正在确认空清单，记录暂时保留',
        parcels: [], expectedCount: null, readAt: snapshot.readAt};
    }
    // 成功状态只代表 MTOP 传输成功；未知业务响应不能为旧 DOM 或空页背书。
    const confirmedEmpty = count === 0 || query.manifest?.legacyEmpty === true;
    if (query.state === 'ready' && knownManifest && !snapshot.retryable && !countMismatch
        && (snapshot.state !== 'filtered_empty' || confirmedEmpty)) return attachProducts(snapshot, counts);
    const state = query.state === 'login_required' ? 'login_required'
      : ['error', 'other_tab'].includes(query.state)
        || (query.state === 'ready' && !knownManifest) ? 'error' : 'loading';
    return {state, message: state === 'login_required' ? '请重新登录淘宝'
      : query.state === 'other_tab' ? '请切回淘宝待取件'
      : state === 'error' ? '同步失败，记录已保留' : '正在确认最新清单…',
      parcels: [], expectedCount: null, readAt: snapshot.readAt};
  }
  Object.defineProperty(window, '__tutuTaobaoFreshness', {value: Object.freeze({read, verify, pageText})});
  function install() {
    const mtop = window.lib?.mtop;
    if (!mtop || typeof mtop.request !== 'function' || installed.has(mtop)) return;
    const original = mtop.request;
    mtop.request = function(params, success, failure) {
      const api = String(params?.api || '').toLowerCase();
      if (api !== listAPI) return original.apply(this, arguments);
      let options;
      // 此字段来自官方页面自身的刷新路径，在 MTOP 生成签名之前添加。
      try {
        const data = typeof params.data === 'string' ? JSON.parse(params.data) : params.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) return original.apply(this, arguments);
        options = {...params, data: {...data, refresh: true,
          activeTab: data.activeTab || 'PENDING_PICKUP'}};
      } catch { return original.apply(this, arguments); }
      // 官方 MTOP 会将 options.data 原地转成 JSON 字符串，先保留标签值。
      const requestedTab = options.data.activeTab;
      // POINT_0 是官方全站默认值；指定站点、柜组或时间范围均不算完整清单。
      const fullList = (!options.data.stationCode || options.data.stationCode === 'POINT_0')
        && !options.data.cbntGrpId && !options.data.checkTime && !options.data.createTime;
      const id = ++serial;
      pending.add(id);outcome = 'loading';manifest = null;products = new Map();
      let settled = false;
      function finish(response) {
        if (settled) return;
        settled = true;pending.delete(id);
        if (id !== serial) return;
        const codes = Array.isArray(response?.ret) ? response.ret.map(String) : [];
        // MTOP 会自行尝试更新请求 token；最终仍失败也不等于账号已退出。
        // 普通错误保留记录并允许下轮同步，只有官方会话失效才要求用户登录。
        outcome = codes.some(code => /^SUCCESS(?:::|$)/.test(code)) ? 'ready'
          : codes.some(code => /SESSION_EXPIRED|SID_INVALID|AUTH_REJECT|NEED_LOGIN/.test(code)) ? 'login_required' : 'error';
        if (outcome === 'ready') {
          // 与官方 main.js 的请求适配器一致：onReceiveData 取 data.result || data.data。
          // 仅保留旧版直接业务对象兼容，不递归猜测任意字段或解析任意字符串。
          const outer = response?.data;
          const envelope = outer?.result ? 'result' : outer?.data ? 'data' : 'direct';
          const body = outer?.result || outer?.data || outer;
          const components = body?.componentList;
          const tabInfo = Array.isArray(components) ? components.find(part => part?.componentCode === 'tabInfo')?.data : null;
          const active = Array.isArray(tabInfo) ? tabInfo.find(tab => tab?.active === true)?.tabKey : null;
          const count = Array.isArray(tabInfo) ? tabInfo.find(tab => tab?.tabKey === 'PENDING_PICKUP')?.count : null;
          const pendingGroups = Array.isArray(components)
            ? components.find(part => part?.componentCode === 'stationPkgGroup')?.data?.stationGroupList : null;
          const groups = body?.staPkgAssembles;
          const legacyCount = Array.isArray(groups) && groups.every(group => Array.isArray(group?.certainPkgList))
            ? groups.reduce((count, group) => count + group.certainPkgList.length, 0) : null;
          manifest = {schema: Array.isArray(components) ? 'components'
            : Array.isArray(groups) ? 'legacy' : 'unknown', envelope,
            businessSuccess: typeof body?.success === 'boolean' ? body.success : null,
            componentCount: Array.isArray(components) ? components.length : null,
            pendingGroupCount: Array.isArray(pendingGroups) ? pendingGroups.length : null,
            responseEmpty: count === 0 && active === 'PENDING_PICKUP'
              && Array.isArray(pendingGroups) && pendingGroups.length === 0 && !(legacyCount > 0),
            stationGroupPresent: Array.isArray(components) && components.some(part => part?.componentCode === 'stationPkgGroup'),
            emptyComponentPresent: Array.isArray(components) && components.some(part => part?.componentCode === 'noPackage'),
            legacyGroupCount: Array.isArray(groups) ? groups.length : null,
            legacyPackageCount: legacyCount,
            legacyEmpty: Array.isArray(groups) && groups.length === 0 && !!body?.noPkgInfoResp,
            fullList, requestedTab: tabs.includes(requestedTab) ? requestedTab : null,
            activeTab: tabs.includes(active) ? active : null,
            pendingCount: Number.isInteger(count) && count >= 0 && count <= 10000 ? count
              : !Array.isArray(components) && Number.isInteger(legacyCount) && legacyCount <= 10000 ? legacyCount : null};
          if (body?.success === false) outcome = 'error';
          else if ((active && active !== 'PENDING_PICKUP') || requestedTab !== 'PENDING_PICKUP') outcome = 'other_tab';
          else if (fullList) products = pickupProducts(pendingGroups, Array.isArray(components) ? null : groups);
        }
        discardPageSnapshot();
        completedAt = Date.now();
      }
      const callback = fn => typeof fn === 'function' ? function(response) {
        finish(response);return fn.apply(this, arguments);
      } : fn;
      try {
        const result = original.call(this, options, callback(success), callback(failure));
        if (result && typeof result.then === 'function') result.then(finish, finish);
        return result;
      } catch (error) { finish(null);throw error; }
    };
    installed.add(mtop);
  }
  // 外部库的 load 事件先于业务脚本执行；轮询兼容动态加载的 MTOP。
  document.addEventListener('load', install, true);
  document.addEventListener('DOMContentLoaded', install);
  const timer = setInterval(install, 25);
  setTimeout(() => clearInterval(timer), 30000);
  install();
})();
