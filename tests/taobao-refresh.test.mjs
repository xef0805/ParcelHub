import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {mergeOfficialSnapshot, filterParcels} from '../preview/model.mjs';
import {OfficialEmptyConfirmation} from '../preview/service-status.mjs';

const source = await readFile(new URL('../shared/taobao-refresh.js', import.meta.url), 'utf8');
const parsePage = vm.runInNewContext(await readFile(new URL('../shared/cainiao-reader.js', import.meta.url), 'utf8'));
const api = 'mtop.cainiao.pickup.plus.queryMultiStaPackages4Xy';
const success = {ret: ['SUCCESS::调用成功'], data: {result: {privateTestValue: 'not-for-status', componentList: [
  {componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', active: true}]}
]}}};
function setup(request, path = '/wow/z/uniapp/1100333/last-mile-fe/m-end-school-tab/home', page = {}) {
  let now = 1000;
  const listeners = new Map(), intervals = [];
  class TestDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const window = {lib: {mtop: {request}}, localStorage: page.storage};
  const context = vm.createContext({window, location: {hostname: 'pages-fast.m.taobao.com', pathname: path},
    document: {body: {innerText: page.bodyText || ''}, getElementById: id => page.nodes?.[id] || null,
      addEventListener(event, callback) {
        const previous = listeners.get(event);
        listeners.set(event, previous ? () => { previous(); callback(); } : callback);
      }},
    Date: TestDate, URL, setInterval: fn => (intervals.push(fn), intervals.length), setTimeout() {}, clearInterval() {}});
  vm.runInContext(source, context);
  return {window, read: () => window.__tutuTaobaoFreshness?.read(), advance: ms => now += ms, listeners, intervals,
    inject: () => vm.runInContext(source, context), evaluate: script => vm.runInContext(script, context)};
}
const tick = async () => { await Promise.resolve();await Promise.resolve(); };

test('普通取件查询沿用官方 refresh:true，保留其他参数，不修改原始对象或 Promise', async () => {
  let captured, owner;
  const promise = Promise.resolve(success);
  const h = setup(function(params) {captured = params;owner = this;return promise;});
  const input = {api, data: {stationCode: 'TEST', activeTab: 'PENDING_PICKUP', refresh: false}, timeout: 1000};
  const original = JSON.stringify(input);
  const returned = h.window.lib.mtop.request(input);
  assert.equal(returned, promise);
  assert.equal(owner, h.window.lib.mtop);
  assert.equal(captured.data.refresh, true);
  assert.equal(captured.data.stationCode, 'TEST');
  assert.equal(captured.data.activeTab, 'PENDING_PICKUP');
  assert.equal(captured.timeout, 1000);
  assert.equal(JSON.stringify(input), original);
  assert.equal(h.read().state, 'loading');
  await tick();
  assert.equal(h.read().state, 'loading');
  h.advance(500);
  assert.equal(h.read().state, 'ready');
  assert.ok(!JSON.stringify(h.read()).includes('privateTestValue'));
});

test('旧 DOM、未调用清单接口及无关请求不能证明刷新成功；其他业务请求完全保持原样', async () => {
  let args;
  const h = setup(function() {args = [...arguments];return Promise.resolve(success);});
  assert.equal(h.read().state, 'waiting');
  const input = {api: 'mtop.cainiao.pickup.waybill.createCollectionTask', data: {action: 'unchanged'}};
  const callback = () => {};
  await h.window.lib.mtop.request(input, callback);
  assert.equal(args[0], input);
  assert.equal(args[1], callback);
  h.advance(10000);
  assert.equal(h.read().state, 'waiting');
});

test('兼容 JSON 字符串数据与官方回调，原样转交响应及回调返回值', () => {
  let captured, returnValue;
  const h = setup((params, callback) => {captured = params;returnValue = callback(success);return 'original-return';});
  const input = {api, data: '{"stationCode":"TEST"}'};
  assert.equal(h.window.lib.mtop.request(input, response => {assert.equal(response, success);return 42;}), 'original-return');
  assert.equal(returnValue, 42);
  assert.equal(captured.data.refresh, true);
  assert.equal(input.data, '{"stationCode":"TEST"}');
  h.advance(500);
  assert.equal(h.read().state, 'ready');
});

test('接口报错、登录失效和同步异常不能把旧卡片标为最新', async () => {
  for (const [ret, state] of [
    ['FAIL_SYS_SESSION_EXPIRED::登录失效', 'login_required'],
    ['FAIL_SYS_SID_INVALID::会话无效', 'login_required'],
    ['FAIL_SYS_AUTH_REJECT::认证失效', 'login_required'],
    ['FAIL_SYS_NEED_LOGIN::需要登录', 'login_required'],
    ['FAIL_SYS_TOKEN_EXOIRED::令牌过期', 'error'],
    ['FAIL_SYS_TOKEN_EXPIRED::令牌过期', 'error'],
    ['FAIL_SYS_TOKEN_EMPTY::缺少令牌', 'error'],
    ['FAIL_SYS_SERVICE_FAULT::请求失败', 'error']
  ]) {
    const error = {ret: [ret]};
    const h = setup(() => Promise.reject(error));
    await assert.rejects(h.window.lib.mtop.request({api, data: {}}), value => value === error);
    await tick();h.advance(500);
    assert.equal(h.read().state, state);
  }
  const error = new Error('test network error'), h = setup(() => {throw error;});
  assert.throws(() => h.window.lib.mtop.request({api, data: {}}), value => value === error);
  assert.equal(h.read().state, 'error');
});

test('请求凭证更新失败不要求重登，后续成功查询可以恢复读取，失败期间保留记录', async () => {
  const row = {providerID: 'taobao', title: '测试包裹', station: '测试驿站', pickupCode: '1-2-3456', carrier: '中通', trackingNumber: 'TESTZTO00001'};
  const snapshot = {state: 'ready', parcels: [row], expectedCount: 1, readAt: new Date().toISOString()};
  const state = mergeOfficialSnapshot({version: 1, customProviders: [], parcels: []}, snapshot);
  const before = JSON.stringify(state);
  let response = {ret: ['FAIL_SYS_TOKEN_EXOIRED::令牌过期']};
  const h = setup(() => Promise.resolve(response));
  const verify = h.window.__tutuTaobaoFreshness.verify;
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  for (const page of [snapshot, {...snapshot, state: 'filtered_empty', parcels: [], expectedCount: null}]) {
    const blocked = verify(page);
    assert.equal(blocked.state, 'error');
    assert.equal(blocked.parcels.length, 0);
    assert.throws(() => mergeOfficialSnapshot(state, blocked));
    assert.equal(JSON.stringify(state), before);
  }
  // 即使请求 token 的错误是暂时的，真正显示登录页时仍必须让用户完成验证。
  assert.equal(verify({...snapshot, state: 'login_required'}).state, 'login_required');
  response = success;
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(verify(snapshot), snapshot);
  assert.equal(mergeOfficialSnapshot(state, verify(snapshot)).parcels.length, 1);
});

test('并发查询等待全部结束，旧查询的迟到结果不能覆盖较新查询失败', async () => {
  const complete = [];
  const h = setup(() => new Promise((resolve, reject) => complete.push({resolve, reject})));
  const first = h.window.lib.mtop.request({api, data: {}});
  const second = h.window.lib.mtop.request({api, data: {}});
  complete[1].reject({ret: ['FAIL_SYS_SERVICE_FAULT']});
  await assert.rejects(second);await tick();h.advance(500);
  assert.equal(h.read().state, 'loading');
  complete[0].resolve(success);await first;await tick();
  assert.equal(h.read().state, 'error');
});

test('辅助查件接口不能证明完整清单已刷新；畸形请求保留官方处理', async () => {
  let captured;
  const h = setup(params => {captured = params;return Promise.resolve(success);});
  const input = {api: 'mtop.cainiao.pickup.xiaoyuan.queryMultisitePkgs', data: {pageNum: 1}};
  await h.window.lib.mtop.request(input);await tick();h.advance(500);
  assert.equal(captured, input);
  assert.equal(h.read().state, 'waiting');
  const invalid = setup(params => {captured = params;return Promise.resolve(success);});
  const bad = {api, data: '{invalid'};
  await invalid.window.lib.mtop.request(bad);await tick();
  assert.equal(captured, bad);
  assert.equal(invalid.read().state, 'waiting');
});

test('延迟加载 MTOP 可安装，重复脚本及库 load 事件不重复包装；身份码页不注入', async () => {
  let calls = 0;
  const h = setup(null);
  h.window.lib.mtop.request = () => {calls++;return Promise.resolve(success);};
  h.listeners.get('load')();
  const installed = h.window.lib.mtop.request;
  h.inject();h.listeners.get('load')();h.intervals[0]();
  assert.equal(h.window.lib.mtop.request, installed);
  await installed({api, data: {}});await tick();h.advance(500);
  assert.equal(calls, 1);
  assert.equal(h.read().serial, 1);
  assert.equal(h.read().state, 'ready');
  const identity = setup(() => {}, '/wow/z/uniapp/1100410/last-mile-fe/m-end-identity-code/home');
  assert.equal(identity.read(), undefined);
});

test('实际导入门禁拒绝旧清单和旧空页；成功的新清单才归档已取件', async () => {
  const catalog = JSON.parse(await readFile(new URL('../shared/catalog.json', import.meta.url), 'utf8'));
  const row = {providerID: 'taobao', title: '测试包裹', station: '测试驿站', pickupCode: '1-2-0003', carrier: '中通', trackingNumber: 'TESTZTO00001'};
  const snapshot = parcels => ({state: 'ready', message: '', parcels, expectedCount: parcels.length, readAt: new Date().toISOString()});
  const state = mergeOfficialSnapshot({version: 1, customProviders: [], parcels: []}, snapshot([row]));
  const before = JSON.stringify(state);
  let complete;
  const h = setup(() => new Promise(resolve => {complete = resolve;}));
  const verify = h.window.__tutuTaobaoFreshness.verify;
  for (const parcels of [[row], []]) {
    const blocked = verify(snapshot(parcels));
    assert.equal(blocked.state, 'loading');
    assert.equal(blocked.parcels.length, 0);
    assert.equal(blocked.expectedCount, null);
    assert.throws(() => mergeOfficialSnapshot(state, blocked));
    assert.equal(JSON.stringify(state), before);
  }
  const promise = h.window.lib.mtop.request({api, data: {}});
  complete(success);await promise;await tick();
  assert.equal(verify(snapshot([])).state, 'loading');
  h.advance(500);
  const next = mergeOfficialSnapshot(state, verify(snapshot([])));
  assert.equal(filterParcels(next, catalog).length, 0);
  assert.equal(filterParcels(next, catalog, {collected: true}).length, 1);
});

test('实际门禁转交登录，页面错误等待本轮查询，失败及重试不能复用上次成功', async () => {
  let response = success;
  const h = setup(() => Promise.resolve(response));
  const verify = h.window.__tutuTaobaoFreshness.verify;
  const snapshot = {state: 'ready', parcels: [{trackingNumber: 'PRIVATE_TEST'}], expectedCount: 1, readAt: new Date().toISOString()};
  const login = {...snapshot, state: 'login_required'};
  const pageError = {...snapshot, state: 'error'};
  assert.equal(verify(login), login);
  assert.equal(verify(pageError).state, 'loading');
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(verify(snapshot), snapshot);
  assert.equal(verify(pageError), pageError);
  response = {ret: ['FAIL_SYS_SERVICE_FAULT']};
  const retry = h.window.lib.mtop.request({api, data: {}});
  assert.equal(verify(snapshot).state, 'loading');
  await retry;await tick();h.advance(500);
  assert.equal(verify(snapshot).state, 'error');
  assert.ok(!JSON.stringify(verify(snapshot)).includes('PRIVATE_TEST'));
  response = {ret: ['FAIL_SYS_SESSION_EXPIRED']};
  await h.window.lib.mtop.request({api, data: {}});await tick();
  assert.equal(verify(snapshot).state, 'login_required');
});

test('首次查询明确请求待取件，用户主动选择其他标签仍原样发送但不能导入', async () => {
  let captured;
  const h = setup(params => {captured = params;return Promise.resolve(success);});
  const original = {api, data: {stationCode: 'TEST'}};
  await h.window.lib.mtop.request(original);await tick();h.advance(500);
  assert.equal(captured.data.activeTab, 'PENDING_PICKUP');
  assert.equal(original.data.activeTab, undefined);
  for (const activeTab of ['TRACKING', 'SIGNED', 'RETURNED']) {
    await h.window.lib.mtop.request({api, data: {activeTab}});await tick();h.advance(500);
    assert.equal(captured.data.activeTab, activeTab);
    assert.equal(h.read().state, 'other_tab');
    assert.equal(h.window.__tutuTaobaoFreshness.verify({state: 'ready', parcels: [], readAt: 'test'}).state, 'error');
  }
});

test('复现空状态与旧数量冲突，等待新请求及页面更新后才导入新到包裹', async () => {
  let complete;
  const h = setup(() => new Promise(resolve => {complete = resolve;}));
  const verify = h.window.__tutuTaobaoFreshness.verify;
  const before = parsePage('待取件（1）\n未查到100****0000的包裹');
  assert.equal(before.state, 'error');
  assert.equal(before.retryable, true);
  assert.equal(verify(before).state, 'loading');
  const request = h.window.lib.mtop.request({api, data: {}});
  assert.equal(verify(before).state, 'loading');
  complete(success);await request;await tick();h.advance(500);
  assert.equal(verify(before).state, 'loading');
  const after = parsePage('待取件（1）\n测试北门驿站\n看包裹\n01-2-0003\n今日到站\n中通 TESTZTO00001\n还有包裹未显示？查询取件码');
  const verified = verify(after);
  assert.equal(verified.state, 'ready');
  const updated = mergeOfficialSnapshot({version: 1, customProviders: [], parcels: []}, JSON.parse(JSON.stringify(verified)));
  assert.equal(updated.parcels.length, 1);
  assert.equal(updated.parcels[0].trackingNumber, 'TESTZTO00001');
  assert.throws(() => mergeOfficialSnapshot(updated, verify(before)));
});

test('空页、残留卡片和数量矛盾仍不能清空，诊断只记录数量和布尔状态', async () => {
  const response = {ret: ['SUCCESS::test'], data: {componentList: [
    {componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', active: true, count: 0}]}
  ], mobile: 'PRIVATE_PHONE', waybillNo: 'PRIVATE_WAYBILL'}};
  const h = setup(() => Promise.resolve(response));
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  const verify = h.window.__tutuTaobaoFreshness.verify;
  for (const text of [
    '待取件（1）\n未查到100****0000的包裹',
    '待取件\n0\n未查到100****0000的包裹\n01-2-0003',
    '待取件（1）\n暂无待取包裹'
  ]) {
    const snapshot = parsePage(text);
    assert.equal(verify(snapshot).state, 'loading');
    assert.equal(snapshot.diagnostics.badgeCount === null || typeof snapshot.diagnostics.badgeCount === 'number', true);
    assert.ok(!JSON.stringify(snapshot.diagnostics).includes('100****0000'));
    assert.ok(!JSON.stringify(snapshot.diagnostics).includes('01-2-0003'));
  }
  assert.equal(h.read().manifest.pendingCount, 0);
  assert.equal(h.read().manifest.activeTab, 'PENDING_PICKUP');
  assert.ok(!JSON.stringify(h.read()).includes('PRIVATE_'));
});

test('服务端返回其他活动标签时拒绝导入，未知响应只显示未知而不编造数量', async () => {
  let response = {ret: ['SUCCESS::test'], data: {componentList: [
    {componentCode: 'tabInfo', data: [{tabKey: 'SIGNED', active: true}, {tabKey: 'PENDING_PICKUP', count: 2}]}
  ]}};
  const h = setup(() => Promise.resolve(response));
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(h.read().state, 'other_tab');
  assert.equal(h.read().manifest.pendingCount, 2);
  response = {ret: ['SUCCESS::test'], data: {result: {unrecognized: true}}};
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(h.read().manifest.schema, 'unknown');
  assert.equal(h.read().manifest.pendingCount, null);
});

test('新响应仍有包裹时，旧空页不能归档；页面数量须与响应明确给出的待取数量相符', async () => {
  const h = setup(() => Promise.resolve({ret: ['SUCCESS::test'], data: {componentList: [
    {componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', active: true, count: 1}]}
  ]}}));
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  const verify = h.window.__tutuTaobaoFreshness.verify;
  for (const text of ['待取件\n0\n暂无待取件', '待取件\n未查到100****0000的包裹']) {
    assert.equal(verify(parsePage(text)).state, 'loading');
  }
  const snapshot = {state: 'ready', expectedCount: 1, parcels: [{trackingNumber: 'TEST_ONLY'}], readAt: 'test'};
  assert.equal(verify(snapshot), snapshot);
  assert.equal(verify({...snapshot, expectedCount: 2}).state, 'loading');
});

test('官方库原地将 data 转成签名用 JSON 后，仍能确认待取标签且不改调用方数据', async () => {
  const input = {api, data: {stationCode: 'TEST'}};
  const h = setup(params => {
    params.data = JSON.stringify(params.data);
    return Promise.resolve(success);
  });
  await h.window.lib.mtop.request(input);await tick();h.advance(500);
  assert.equal(h.read().state, 'ready');
  assert.equal(h.read().manifest.requestedTab, 'PENDING_PICKUP');
  assert.equal(input.data.stationCode, 'TEST');
  assert.equal(input.data.activeTab, undefined);
});

// 包装路径依据 2026-11-08 核对的官方 main.js 模块7354，以下内容全部虚构。
test('按官方适配器解包 result 或 data，再核对本轮待取标签和数量', async () => {
  for (const envelope of ['result', 'data']) {
    const body = {componentList: [
      {componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', active: true, count: 2}]},
      {componentCode: 'stationPkgGroup', data: []}
    ], mobile: 'PRIVATE_PHONE', waybillNo: 'PRIVATE_WAYBILL'};
    const response = {ret: ['SUCCESS::test'], data: {[envelope]: body}};
    const before = JSON.stringify(response);
    const h = setup(() => Promise.resolve(response));
    await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
    assert.equal(h.read().manifest.schema, 'components');
    assert.equal(h.read().manifest.envelope, envelope);
    assert.equal(h.read().manifest.pendingCount, 2);
    assert.equal(h.read().manifest.activeTab, 'PENDING_PICKUP');
    assert.equal(h.read().manifest.stationGroupPresent, true);
    const verify = h.window.__tutuTaobaoFreshness.verify;
    const good = {state: 'ready', expectedCount: 2, parcels: [{}, {}], readAt: 'test'};
    assert.equal(verify(good), good);
    assert.equal(verify({...good, expectedCount: 0, parcels: []}).state, 'loading');
    assert.equal(verify(parsePage('待取件\n未查到100****0000的包裹')).state, 'loading');
    assert.equal(JSON.stringify(response), before);
    assert.ok(!JSON.stringify(h.read()).includes('PRIVATE_'));
  }
});

test('官方 result 优先于 data；旧结构诊断只输出组数、包裹数和明确空状态', async () => {
  let response = {ret: ['SUCCESS::test'], data: {
    result: {staPkgAssembles: [{certainPkgList: [{waybillNo: 'PRIVATE_TEST'}]}]},
    data: {componentList: []}
  }};
  const h = setup(() => Promise.resolve(response));
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(h.read().manifest.schema, 'legacy');
  assert.equal(h.read().manifest.legacyGroupCount, 1);
  assert.equal(h.read().manifest.legacyPackageCount, 1);
  assert.equal(h.read().manifest.legacyEmpty, false);
  assert.ok(!JSON.stringify(h.read()).includes('PRIVATE_'));
  response = {ret: ['SUCCESS::test'], data: {data: {staPkgAssembles: [], noPkgInfoResp: {mobile: 'PRIVATE_PHONE'}}}};
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(h.read().manifest.legacyEmpty, true);
  assert.equal(h.window.__tutuTaobaoFreshness.verify(parsePage('待取件\n未查到100****0000的包裹')).state, 'filtered_empty');
  assert.ok(!JSON.stringify(h.read()).includes('PRIVATE_'));
});

test('用户诊断中的未知成功响应、字符串和业务失败不能为旧清单或空清单背书', async () => {
  for (const data of [{result: {unknown: true}}, {data: 'PRIVATE_RESPONSE'}, {result: {success: false, componentList: []}}]) {
    const h = setup(() => Promise.resolve({ret: ['SUCCESS::test'], data}));
    await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
    const verify = h.window.__tutuTaobaoFreshness.verify;
    for (const snapshot of [
      {state: 'ready', expectedCount: 0, parcels: [], readAt: 'test'},
      {state: 'ready', expectedCount: 1, parcels: [{}], readAt: 'test'},
      parsePage('待取件\n未查到100****0000的包裹')
    ]) assert.equal(verify(snapshot).state, 'error');
    assert.ok(!JSON.stringify(h.read()).includes('PRIVATE_'));
  }
});

test('手机号空页只有得到本轮响应的零件证据才能进入二次空清单确认', async () => {
  let count;
  const h = setup(() => Promise.resolve({ret: ['SUCCESS::test'], data: {result: {componentList: [
    {componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', active: true, count}]},
    {componentCode: 'noPackage', data: {mobile: 'PRIVATE_PHONE'}}
  ]}}}));
  const snapshot = parsePage('待取件\n未查到100****0000的包裹');
  const verify = h.window.__tutuTaobaoFreshness.verify;
  for (const value of [undefined, 1, 0]) {
    count = value;
    await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
    assert.equal(verify(snapshot).state, value === 0 ? 'filtered_empty' : 'loading');
  }
});

test('解包后的旧清单不能被旧空页覆盖；缺少活动标签或残缺旧结构不能确认完整清单', async () => {
  for (const body of [
    {staPkgAssembles: [{certainPkgList: [{waybillNo: 'TEST_ONLY'}]}]},
    {staPkgAssembles: [{}]},
    {componentList: []},
    {componentList: [{componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', count: 0}]}]}
  ]) {
    const h = setup(() => Promise.resolve({ret: ['SUCCESS::test'], data: {result: body}}));
    await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
    const verify = h.window.__tutuTaobaoFreshness.verify;
    for (const snapshot of [
      parsePage('待取件\n0\n暂无待取件'),
      parsePage('待取件\n未查到100****0000的包裹')
    ]) assert.notEqual(verify(snapshot).state, snapshot.state);
  }
});

const pendingPath = '/wow/z/uniapp/1100333/last-mile-fe/m-end-school-tab/home';
const staleCard = '待取件（1）\n测试北门驿站\n看包裹\n01-2-0003\n今日到站\n中通 TESTZTO00001\n还有包裹未显示？查询取件码\n加载中';
function emptyManifest(stationGroupList = []) {
  return {ret: ['SUCCESS::test'], data: {data: {componentList: [
    {componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', active: true, count: 0}]},
    {componentCode: 'stationPkgGroup', data: {stationGroupList}}
  ], staPkgAssembles: []}}};
}

test('从本轮待取卡片取商品名和缩略图，保留包裹编号和快递信息', async () => {
  const trackingNumber = 'TESTZTO00001';
  const snapshot = parsePage(staleCard);
  const productTitle = '无线机械键盘';
  const productImageURL = 'https://img.alicdn.com/bao/uploaded/i1/123456789/O1CN0product.jpg';
  const response = emptyManifest([{stationGroup: [
    {componentCode: 'groupList', data: {groupList: [{packageList: [
      {waybillNo: trackingNumber.toLowerCase(), picUrl: productImageURL.slice(6) + '?width=80',
        thirdLine: [{type: 'CHARACTER', text: productTitle}]}
    ]}]}},
    {componentCode: 'recommend', data: {packageList: [{waybillNo: trackingNumber,
      thirdLine: [{type: 'ITEM_TITLE', text: '不相关的推荐商品'}]}]}}
  ]}]);
  response.data.data.componentList[0].data[0].count = 1;
  const h = setup(() => Promise.resolve(response));
  const verify = h.window.__tutuTaobaoFreshness.verify;
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  const enriched = verify(snapshot);
  const row = enriched.parcels[0];
  assert.equal(row.productTitle, productTitle);
  assert.equal(row.productImageURL, productImageURL);
  assert.equal(row.title, snapshot.parcels[0].title);
  assert.equal(row.pickupCode, snapshot.parcels[0].pickupCode);
  assert.doesNotMatch(JSON.stringify(h.read()), /TESTZTO00001|无线机械键盘|O1CN0product/);
  const local = mergeOfficialSnapshot({version: 1, customProviders: [], parcels: []}, snapshot);
  local.parcels[0].note = '记得带取件袋';
  const merged = mergeOfficialSnapshot(local, enriched);
  const refreshedWithoutGoods = mergeOfficialSnapshot(merged, snapshot);
  assert.equal(refreshedWithoutGoods.parcels[0].id, local.parcels[0].id);
  assert.equal(refreshedWithoutGoods.parcels[0].title, local.parcels[0].title);
  assert.equal(refreshedWithoutGoods.parcels[0].note, local.parcels[0].note);
  assert.equal(refreshedWithoutGoods.parcels[0].productImageURL, productImageURL);
  assert.equal(filterParcels(refreshedWithoutGoods, [], {search: productTitle}).length, 1);
  assert.equal(verify({...snapshot, parcels: [{...snapshot.parcels[0], trackingNumber: 'TESTZTO00002'}]}).parcels[0].productTitle, undefined);
});

test('物流图标、重复运单和失效响应不能导入商品资料，商品名可以单独导入', async () => {
  const snapshot = parsePage(staleCard);
  const row = {waybillNo: 'TESTZTO00001', picUrl: 'https://gw.alicdn.com/imgextra/i1/shipper.png',
    thirdLine: [{text: '商品名称：收纳袋'}]};
  const packages = [row];
  let response = emptyManifest([{stationGroup: [{componentCode: 'packageList', data: {packageList: packages}}]}]);
  response.data.data.componentList[0].data[0].count = 1;
  const h = setup(() => Promise.resolve(response));
  const verify = h.window.__tutuTaobaoFreshness.verify;
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(verify(snapshot).parcels[0].productTitle, '收纳袋');
  assert.equal(verify(snapshot).parcels[0].productImageURL, undefined);
  packages.push({...row, thirdLine: [{text: '商品名称：另一件商品'}]});
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(verify(snapshot).parcels[0].productTitle, undefined);
  response = {ret: ['FAIL_SYS_SERVICE_FAULT']};
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(verify(snapshot).state, 'error');
  assert.equal(verify(snapshot).parcels.length, 0);
});

test('响应未返回商品资料时，从已核对取件码的可见淘宝卡片读取商品', async () => {
  const liveText = staleCard.replace('中通 TESTZTO00001', '无线机械键盘\n中通 TESTZTO00001');
  const snapshot = parsePage(liveText);
  const number = snapshot.parcels[0].trackingNumber;
  const pickupCode = snapshot.parcels[0].pickupCode;
  const productImageURL = 'https://img.alicdn.com/bao/uploaded/i2/123456789/O1CN0product.jpg_100x100.jpg';
  const visible = {getClientRects: () => [1], closest: () => null};
  const thumbnail = {...visible, currentSrc: '', getAttribute: name => name === 'data-src' ? productImageURL : null};
  const logo = {...visible, currentSrc: 'https://gw.alicdn.com/imgextra/i1/carrier.png', getAttribute: () => null};
  const row = {...visible, id: 'package-' + number.toLowerCase(),
    innerText: [pickupCode, '今天到站', '无线机械键盘', '中通 ' + number].join('\n'),
    querySelectorAll: selector => selector === 'img' ? [logo, thumbnail]
      : ['今天到站', '无线机械键盘', '中通 ' + number].map(innerText => ({...visible, innerText}))};
  const other = {...row, id: 'package-TESTZTO00002'};
  const cards = [row, other];
  const page = {nodes: {'ice-container': {innerText: liveText, querySelectorAll: () => cards}}};
  const response = emptyManifest();
  response.data.data.componentList[0].data[0].count = 1;
  const h = setup(() => Promise.resolve(response), pendingPath, page);
  const verify = h.window.__tutuTaobaoFreshness.verify;
  assert.equal(verify(snapshot).state, 'loading');
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  const enriched = verify(snapshot);
  assert.equal(enriched.parcels[0].productTitle, '无线机械键盘');
  assert.equal(enriched.parcels[0].productImageURL, productImageURL);
  assert.equal(enriched.parcels[0].pickupCode, pickupCode);
  cards.push({...row});
  assert.equal(verify(snapshot).parcels[0].productImageURL, undefined);
  cards.pop();
  row.innerText = row.innerText.replace(pickupCode, '99-99-9999');
  assert.equal(verify(snapshot).parcels[0].productTitle, undefined);
  assert.equal(verify(snapshot).parcels[0].productImageURL, undefined);
});

test('只移除当前待取页的 FCC 首屏快照，实时主体为空也不读取旧快照', () => {
  const key = 'fcc-cache--' + pendingPath;
  const values = new Map([[key, 'PRIVATE_OLD_HTML'], ['other-page-cache', 'KEEP'], ['login-state', 'KEEP']]);
  const page = {bodyText: staleCard, storage: {removeItem: key => values.delete(key)}, nodes: {
    'ice-container': {innerText: '待取件\n未查到100****0000的包裹'},
    'fcc-snapshot-placeholder': {remove() {delete page.nodes['fcc-snapshot-placeholder'];}}
  }};
  const h = setup(() => Promise.resolve(emptyManifest()), pendingPath, page);
  assert.equal(values.has(key), false);
  assert.equal(values.get('login-state'), 'KEEP');
  assert.equal(values.get('other-page-cache'), 'KEEP');
  assert.equal(h.read().removedSnapshot, true);
  assert.equal(page.nodes['fcc-snapshot-placeholder'], undefined);
  assert.equal(h.window.__tutuTaobaoFreshness.pageText(), page.nodes['ice-container'].innerText);
  page.nodes['ice-container'].innerText = '';
  assert.equal(h.window.__tutuTaobaoFreshness.pageText(), '');
  delete page.nodes['ice-container'];
  assert.equal(h.window.__tutuTaobaoFreshness.pageText(), staleCard);
  assert.ok(!JSON.stringify(h.read()).includes('PRIVATE_'));
});

test('按用户报告回放接口零件、页面残留一件，两次确认后归档且保留手动包裹和历史', async () => {
  const h = setup(() => Promise.resolve(emptyManifest()));
  const snapshot = JSON.parse(JSON.stringify(parsePage(staleCard)));
  assert.equal(snapshot.state, 'ready');
  assert.equal(snapshot.diagnostics.badgeCount, 1);
  assert.equal(snapshot.diagnostics.linkedCodeLineCount, 1);
  const original = mergeOfficialSnapshot({version: 1, customProviders: [], parcels: []}, snapshot);
  original.parcels.push({...original.parcels[0], id: 'manual-only', source: 'sms', providerID: 'manual', credentials: null,
    trackingNumber: 'TESTMANUAL0001', smsOriginal: '虚构短信原文'});
  const before = JSON.stringify(original);
  const verify = h.window.__tutuTaobaoFreshness.verify;
  assert.equal(verify(snapshot).state, 'loading');
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(h.read().manifest.pendingCount, 0);
  assert.equal(h.read().manifest.pendingGroupCount, 0);
  assert.equal(h.read().manifest.responseEmpty, true);
  const confirmation = new OfficialEmptyConfirmation();
  const first = confirmation.accepting(JSON.parse(JSON.stringify(verify({...snapshot, readAt: '2026-11-09T08:00:00.000Z'}))));
  assert.equal(first.state, 'filtered_empty');
  assert.throws(() => mergeOfficialSnapshot(original, first));
  const second = confirmation.accepting(JSON.parse(JSON.stringify(verify({...snapshot, readAt: '2026-11-09T08:00:00.750Z'}))));
  assert.equal(second.state, 'ready');
  assert.equal(second.expectedCount, 0);
  const updated = mergeOfficialSnapshot(original, second);
  assert.deepEqual(filterParcels(updated, []).map(parcel => parcel.id), ['manual-only']);
  assert.equal(filterParcels(updated, [], {collected: true}).length, 1);
  assert.equal(updated.parcels.find(parcel => parcel.id === 'manual-only').smsOriginal, '虚构短信原文');
  assert.equal(JSON.stringify(original), before);
});

test('零件角标缺少明确空分组、残留非空分组或请求失败时保留记录', async () => {
  const responses = [
    emptyManifest([{}]),
    {ret: ['SUCCESS::test'], data: {data: {componentList: [
      {componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', active: true, count: 0}]},
      {componentCode: 'stationPkgGroup', data: {}}
    ]}}},
    {ret: ['FAIL_SYS_SERVICE_FAULT']}
  ];
  const h = setup(() => Promise.resolve(responses.shift()));
  for (let i = 0; i < 3; i++) {
    await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
    const result = h.window.__tutuTaobaoFreshness.verify(parsePage(staleCard));
    assert.ok(['loading', 'error'].includes(result.state));
    assert.equal(result.parcels.length, 0);
    assert.notEqual(result.expectedCount, 0);
  }
});

test('明确空接口仍转交登录或验证错误，后续新请求会撤销旧空证据', async () => {
  let response = emptyManifest();
  const h = setup(() => Promise.resolve(response));
  const verify = h.window.__tutuTaobaoFreshness.verify;
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  assert.equal(verify(parsePage('请重新登录')).state, 'login_required');
  assert.equal(verify(parsePage('请完成验证')).state, 'error');
  assert.equal(verify(parsePage('待取件\n0\n加载中')).state, 'filtered_empty');
  response = {ret: ['FAIL_SYS_SERVICE_FAULT']};
  const retry = h.window.lib.mtop.request({api, data: {}});
  assert.equal(verify(parsePage(staleCard)).state, 'loading');
  await retry;await tick();h.advance(500);
  assert.equal(verify(parsePage(staleCard)).state, 'error');
});

async function nativeReaderScript(methodName = 'readPending') {
  const swift = await readFile(new URL('../ios/ParcelHub/ContentView.swift', import.meta.url), 'utf8');
  const method = swift.split('    func ' + methodName + '() {')[1].split('\n    func ')[0];
  return method.match(/let script = """([\s\S]*?)"""/)[1]
    .replace('\\(reader)', await readFile(new URL('../shared/cainiao-reader.js', import.meta.url), 'utf8'));
}

async function productPage() {
  const script = await nativeReaderScript();
  const visible = {getClientRects: () => [1], closest: () => null};
  const url = 'https://img.alicdn.com/bao/uploaded/i2/123456789/O1CN0product.jpg';
  const attrs = {src: 'https://gw.alicdn.com/imgextra/i4/placeholder.png'};
  const photo = {...visible, complete: false, getAttribute: key => attrs[key] ?? null};
  const row = {...visible, id: 'package-TESTZTO00001', innerText: '取件码：01-2-0003\n无线机械键盘\n中通 TESTZTO00001',
    querySelectorAll: selector => selector === 'img' ? [photo] : [{...visible, innerText: '无线机械键盘'}]};
  const node = {innerText: staleCard, querySelectorAll: () => [row]};
  const response = emptyManifest();
  response.data.data.componentList[0].data[0].count = 1;
  const h = setup(() => Promise.resolve(response), pendingPath, {nodes: {'ice-container': node}});
  const refresh = async () => {
    await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  };
  await refresh();
  return {read: () => JSON.parse(h.evaluate(script)), evaluate: h.evaluate, advance: h.advance, refresh, row, node, photo, attrs, url, response};
}

test('原生诊断能区分卡片未匹配与图片未就绪，只输出计数', async () => {
  const p = await productPage();
  const script = await nativeReaderScript('copyDiagnostics');
  const report = () => JSON.parse(p.evaluate(script)).products;
  assert.deepEqual(report(), {cardMatches:1, responseMatches:0, waitingForImage:1, names:0, thumbnails:0});
  p.attrs.src = p.url;
  assert.deepEqual(report(), {cardMatches:1, responseMatches:0, waitingForImage:0, names:1, thumbnails:1});
  assert.doesNotMatch(p.evaluate(script), /无线机械键盘|TESTZTO00001|01-2-0003|测试北门|alicdn|O1CN0product/);
  p.row.innerText = '01-2-00030';
  assert.equal(report().cardMatches, 0);
});

test('原生读取允许图片晚到一轮，srcset 中的同图多分辨率只导入一张', async () => {
  const p = await productPage();
  assert.equal(p.read().state, 'loading');
  p.attrs.srcset = p.url + '_110x110.jpg_.webp 2x, ' + p.url + '_200x200.jpg_.webp 3x';
  p.advance(750);
  const result = p.read();
  assert.equal(result.state, 'ready');
  assert.equal(result.parcels[0].productTitle, '无线机械键盘');
  assert.equal(result.parcels[0].productImageURL, p.url + '_110x110.jpg_.webp');
  assert.equal(result.parcels[0].pickupCode, '01-2-0003');
  const merged = mergeOfficialSnapshot({version: 1, customProviders: [], parcels: []}, result);
  assert.equal(filterParcels(merged, [], {search:'机械键盘'}).length, 1);
  p.attrs.srcset = p.url + ' 2x, https://img.alicdn.com/i2/123456789/different.jpg 3x';
  assert.equal(p.read().parcels[0].productImageURL, undefined);
});

test('图片一直未加载也按时返回清单，下一次查询失败不能借用上轮商品', async () => {
  const p = await productPage();
  p.row.innerText += '\n商品名：键盘';
  assert.equal(p.read().state, 'loading');
  p.advance(750);
  assert.equal(p.read().state, 'ready');
  assert.equal(p.read().parcels[0].productTitle, '键盘');
  assert.equal(p.read().parcels[0].productImageURL, undefined);
  p.response.ret = ['FAIL_SYS_SERVICE_FAULT'];
  await p.refresh();
  assert.equal(p.read().state, 'error');
  assert.deepEqual(p.read().parcels, []);
});

test('运单相同但取件码仅前缀相同时不借用商品，取件码相近的两件按各自运单补齐', async () => {
  const p = await productPage();
  p.attrs.src = p.url;
  p.row.innerText = p.row.innerText.replace('01-2-0003', '01-2-00030');
  assert.equal(p.read().parcels[0].productTitle, undefined);
  assert.equal(p.read().parcels[0].productImageURL, undefined);
  p.row.innerText = p.row.innerText.replace('01-2-00030', '01-2-0003');
  const other = {...p.row, id:'package-TESTZTO00002', innerText:'01-2-00030\n商品名：鼠标\n中通 TESTZTO00002',
    querySelectorAll: () => []};
  p.node.querySelectorAll = () => [other, p.row];
  p.node.innerText = staleCard.replace('（1）','（2）').replace('还有包裹未显示', other.innerText + '\n还有包裹未显示');
  p.response.data.data.componentList[0].data[0].count = 2;
  await p.refresh();
  const {parcels} = p.read();
  assert.deepEqual(parcels.map(row => row.productTitle), ['无线机械键盘', '鼠标']);
  assert.deepEqual(parcels.map(row => row.productImageURL), [p.url, undefined]);
});

test('本轮响应有商品图而页面仅有商品描述时可以互补，不必等待图片下载', async () => {
  const p = await productPage();
  p.response.data.data.componentList[1].data.stationGroupList = [{stationGroup:[
    {componentCode:'packageList', data:{packageList:[{waybillNo:'TESTZTO00001', picUrl:p.url}]}}
  ]}];
  await p.refresh();
  const result = p.read();
  assert.equal(result.state, 'ready');
  assert.equal(result.parcels[0].productImageURL, p.url);
  assert.equal(result.parcels[0].productTitle, '无线机械键盘');
});

test('执行原生 readPending 的真实脚本，旧快照不阻塞空清单，也不覆盖新到包裹', async () => {
  const script = await nativeReaderScript();
  const page = {bodyText: staleCard, nodes: {'ice-container': {innerText: '待取件\n未查到100****0000的包裹\n加载中'}}};
  let response = emptyManifest();
  const h = setup(() => Promise.resolve(response), pendingPath, page);
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  const confirmation = new OfficialEmptyConfirmation();
  assert.equal(confirmation.accepting(JSON.parse(h.evaluate(script))).state, 'filtered_empty');
  h.advance(750);
  assert.equal(confirmation.accepting(JSON.parse(h.evaluate(script))).state, 'ready');
  response = {ret: ['SUCCESS::test'], data: {data: {componentList: [
    {componentCode: 'tabInfo', data: [{tabKey: 'PENDING_PICKUP', active: true, count: 1}]}
  ]}}};
  page.nodes['ice-container'].innerText = staleCard.replace('TESTZTO00001', 'TESTZTO00002').replace('01-2-0003', '01-2-0004');
  await h.window.lib.mtop.request({api, data: {}});await tick();h.advance(500);
  const next = JSON.parse(h.evaluate(script));
  assert.equal(next.state, 'ready');
  assert.equal(next.parcels[0].trackingNumber, 'TESTZTO00002');
  assert.equal(next.parcels[0].pickupCode, '01-2-0004');
});

test('指定站点或柜组、时间范围的零件结果不能归档其他地点的包裹', async () => {
  const h = setup(() => Promise.resolve(emptyManifest()));
  for (const filter of [{stationCode: 'TEST_SITE'}, {cbntGrpId: 'TEST_CABINET'}, {checkTime: 'TEST_TIME'}, {createTime: 'TEST_TIME'}]) {
    await h.window.lib.mtop.request({api, data: filter});await tick();h.advance(500);
    assert.equal(h.read().manifest.fullList, false);
    assert.equal(h.window.__tutuTaobaoFreshness.verify(parsePage(staleCard)).state, 'error');
  }
  await h.window.lib.mtop.request({api, data: {stationCode: 'POINT_0'}});await tick();h.advance(500);
  assert.equal(h.read().manifest.fullList, true);
  assert.equal(h.window.__tutuTaobaoFreshness.verify(parsePage(staleCard)).state, 'filtered_empty');
  assert.ok(!JSON.stringify(h.read()).includes('TEST_'));
});
