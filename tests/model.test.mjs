import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { demoState, addParcel, addTracking, filterWatching, toggleCollected, filterParcels, validateSavedState, orderedProviders, reorderProvider, bindStationCredential, boundStationProvider, preferredCredentialProvider, credentialProviders, deleteCollected, pickupCredentials, coalesceParcels, matchParcel, mergeOfficialSnapshot, groupCollected } from '../preview/model.mjs';

const catalog = JSON.parse(await readFile(new URL('../shared/catalog.json', import.meta.url), 'utf8'));
const draft = { title: '真实手动记录', station: '测试取件点', providerID: 'fcbox', pickupCode: '000012', carrier: '顺丰', trackingNumber: 'SF00001' };

test('待取和已取都能用连续数字、全角字符、当前备用码搜索，不拼接字段或匹配过期凭证', () => {
  const parcel = {...draft, id:'test', pickupCode:'01-2-0003', trackingNumber:'SF12345678',
    productTitle:'无线键盘', note:'送给家人', credentials:[
      {source:'sms', pickupCode:'008 426', isCurrent:true},
      {source:'sms', pickupCode:'88-8-8899', isCurrent:false}
    ]};
  const state = {parcels:[parcel], stationPreferences:{[draft.station]:{alias:'东门'}}};
  for (const collected of [false, true]) {
    parcel.collectedAt = collected ? '2026-12-11T10:00:00Z' : null;
    const match = search => filterParcels(state, catalog, {collected, search}).length;
    for (const term of ['  0120003 ', '０１－２－０００３', 'sf 1234-5678', '008426', '８ ４２６', '键盘', '家人', '东门', '  ']) {
      assert.equal(match(term), 1, term);
    }
    for (const term of ['8888899', '0003SF', '0120004', '——']) assert.equal(match(term), 0, term);
  }
});

test('取件码保留前导零；添加真实记录不会改变演示标记', () => {
  const initial = demoState(), next = addParcel(initial, draft, catalog);
  assert.equal(next.parcels[0].pickupCode, '000012');
  assert.equal(next.parcels[0].isDemo, false);
  assert.equal(initial.parcels.length, 4);
  assert.equal(next.parcels.filter(p => p.isDemo).length, 4);
});
test('重复运单按公司与完整单号合并，不同运单不因取件码相同被合并', () => {
  const first = addParcel(demoState(), draft, catalog);
  assert.equal(addParcel(first, { ...draft, trackingNumber: ' sf00001 ' }, catalog).parcels.length,5);
  assert.equal(addParcel(first, { ...draft, trackingNumber: 'SF00002' }, catalog).parcels.length, 6);
});
test('已取状态可恢复，演示与手动记录均支持', () => {
  const initial = demoState(), next = toggleCollected(initial, 'demo-1');
  assert.equal(filterParcels(next, catalog).length, 3);
  assert.equal(filterParcels(next, catalog, { collected: true }).length, 1);
  assert.equal(filterParcels(toggleCollected(next, 'demo-1'), catalog).length, 4);
});
test('搜索与平台和取件状态组合过滤', () => {
  const state = demoState();
  assert.equal(filterParcels(state, catalog, { providerID: 'fcbox', search: '008' }).length, 1);
  assert.equal(filterParcels(state, catalog, { providerID: 'cainiao', search: '008' }).length, 0);
  assert.equal(filterParcels(state, catalog, { search: '丰巢' }).length, 1);
});
test('损坏或未知版本的持久化数据不得静默覆盖', () => {
  assert.equal(validateSavedState(demoState(), catalog).version, 1);
  assert.throws(() => validateSavedState({ version: 2 }, catalog));
  const bad = demoState(); bad.parcels[0].providerID = 'missing';
  assert.throws(() => validateSavedState(bad, catalog), /损坏/);
});
test('空白必填项与不存在的平台被拦截', () => {
  assert.throws(() => addParcel(demoState(), { ...draft, pickupCode: ' ' }, catalog), /取件码/);
  assert.throws(() => addParcel(demoState(), { ...draft, providerID: 'missing' }, catalog), /取件平台/);
});

test('身份码排序保存顺序、过滤历史无效项，新增平台仍出现', () => {
  const sorted = orderedProviders(catalog, [], ['fcbox', 'taobao', 'fcbox', 'missing']);
  assert.equal(sorted[0].id, 'fcbox');
  assert.equal(sorted[1].id, 'taobao');
  assert.equal(sorted.some(p => p.id === 'manual'), false);
  const next = reorderProvider(demoState(), sorted, 'taobao', 0);
  assert.equal(orderedProviders(catalog, [], next.providerOrderIDs)[0].id, 'taobao');
  assert.equal(orderedProviders([...catalog, { id: 'new' }], [], next.providerOrderIDs).at(-1).id, 'new');
  assert.equal(reorderProvider(next, sorted, 'missing', 0), next);
});

test('地点首次绑定、保存恢复、更换和解绑互不影响其他地点', () => {
  const original = demoState();
  const first = bindStationCredential(original, '北门驿站', 'taobao', catalog);
  const second = bindStationCredential(first, '南门驿站', 'tuxi', catalog);
  const restored = JSON.parse(JSON.stringify(second));
  assert.equal(boundStationProvider(restored, '北门驿站', catalog).id, 'taobao');
  const changed = bindStationCredential(restored, '北门驿站', 'yishoufa', catalog);
  assert.equal(boundStationProvider(changed, '北门驿站', catalog).id, 'yishoufa');
  assert.equal(boundStationProvider(changed, '南门驿站', catalog).id, 'tuxi');
  assert.equal(boundStationProvider(bindStationCredential(changed, '北门驿站', '', catalog), '北门驿站', catalog), undefined);
  assert.equal(original.stationCredentials, undefined);
  assert.throws(() => bindStationCredential(first, '北门驿站', 'manual', catalog));
});

test('已有常用身份码可直接打开，多种地点绑定时不擅自猜测', () => {
  const one = { stationCredentials: { '北门': 'taobao', '南门': 'taobao' } };
  assert.equal(preferredCredentialProvider(one, catalog).id, 'taobao');
  const multiple = { stationCredentials: { '北门': 'taobao', '南门': 'tuxi' } };
  assert.equal(preferredCredentialProvider(multiple, catalog), undefined);
  assert.equal(preferredCredentialProvider({ ...multiple, preferredCredentialID: 'tuxi' }, catalog).id, 'tuxi');
});

test('身份码固定为四个平台加短信，旧平台入口迁移移除但包裹保留',()=>{
  const old={...demoState(),enabledProviderIDs:['pdd'],stationCredentials:{北门:'jd',南门:'fcbox'},identityBindings:{pdd:{kind:'shareCode',value:'#小程序://拼多多/Example',confirmed:false}}};
  const restored=validateSavedState(old,catalog);
  assert.deepEqual(credentialProviders(restored,catalog).map(p=>p.id),['taobao','tuxi','yishoufa','fcbox','sms']);
  assert.deepEqual(restored.stationCredentials,{南门:'fcbox'});assert.deepEqual(restored.identityBindings,{});
  assert.equal(restored.parcels.length,old.parcels.length);assert.equal(restored.parcels[0].providerID,'manual');
});

test('已取记录按本地日期倒序，同一天同地点归组；恢复待取后移出历史', () => {
  const records=[
    {id:'old',station:'北门',collectedAt:'2026-10-24T12:00:00'},
    {id:'first',station:'北门',collectedAt:'2026-10-25T13:00:00'},
    {id:'other',station:'南门',collectedAt:'2026-10-25T14:00:00'},
    {id:'last',station:'北门',collectedAt:'2026-10-25T15:00:00'},
    {id:'pending',station:'北门',collectedAt:null}];
  const grouped=groupCollected(records);
  assert.deepEqual(grouped.map(p=>p.day),['2026-10-25','2026-10-24']);
  assert.deepEqual(grouped[0].stations.find(s=>s.station==='北门').parcels.map(p=>p.id),['last','first']);
  assert.equal(groupCollected(toggleCollected({parcels:records},'last').parcels)[0].stations.find(s=>s.station==='北门').parcels.length,1);
});

const empty=()=>({version:1,customProviders:[],parcels:[]});
const smsDraft={...draft,title:'1026包裹1号',source:'sms',smsOriginal:'【顺丰】您的快件已到测试取件点，取件码000012，运单号SF00001。',smsSender:'顺丰'};
test('同一短信重复导入只保留一条与原导入时间，已取件不会复活',()=>{
  const first=addParcel(empty(),smsDraft,catalog),again=addParcel(first,smsDraft,catalog);
  assert.equal(again.parcels.length,1);assert.equal(again.parcels[0].smsOriginal,smsDraft.smsOriginal);
  assert.equal(again.parcels[0].smsImportedAt,first.parcels[0].smsImportedAt);
  const collected=toggleCollected(again,again.parcels[0].id);
  assert.equal(filterParcels(addParcel(collected,smsDraft,catalog),catalog).length,0);
});
test('导入结果明确区分新建与重复合并，供界面展示重复提示',()=>{
  const first=addParcel(empty(),smsDraft,catalog);
  assert.equal(first.lastImportWasDuplicate,false);
  const merged=addParcel(first,smsDraft,catalog);
  assert.equal(merged.lastImportWasDuplicate,true);assert.equal(merged.parcels.length,1);
  const newParcel=addParcel(merged,{...smsDraft,pickupCode:'000013',trackingNumber:'SF00002',smsOriginal:'另一条通知：取件码000013。'},catalog);
  assert.equal(newParcel.lastImportWasDuplicate,false);assert.equal(newParcel.parcels.length,2);
});
test('短信与不同平台同运单合并，平台取件码与原文分别保留',()=>{
  const first=addParcel(empty(),smsDraft,catalog);
  const snapshot={state:'ready',expectedCount:1,readAt:new Date().toISOString(),parcels:[{...draft,providerID:'taobao',pickupCode:'1-2-003',title:'官方包裹',carrier:'顺丰速运'}]};
  const next=mergeOfficialSnapshot(first,snapshot);
  assert.equal(next.parcels.length,1);assert.equal(next.parcels[0].smsOriginal,smsDraft.smsOriginal);
  assert.deepEqual(pickupCredentials(next.parcels[0]).map(c=>c.pickupCode).sort(),['000012','1-2-003']);
  const other=addParcel(next,{...smsDraft,providerID:'tuxi',pickupCode:'A-12-039'},catalog);
  assert.equal(other.parcels.length,1);assert.equal(pickupCredentials(other.parcels[0]).length,3);
});
test('缺单号按近72小时同公司地点取件码保守合并，代码重用与不同公司不误合并',()=>{
  const first=addParcel(empty(),{...smsDraft,trackingNumber:''},catalog);
  assert.equal(addParcel(first,{...smsDraft,trackingNumber:'',smsOriginal:'不同通知正文'},catalog).parcels.length,1);
  assert.equal(addParcel(first,{...smsDraft,trackingNumber:'',carrier:'中通',smsOriginal:'其他快递通知'},catalog).parcels.length,2);
  const old={...first,parcels:first.parcels.map(p=>({...p,addedAt:'2025-01-01T00:00:00Z'}))};
  assert.equal(addParcel(old,{...smsDraft,trackingNumber:''},catalog).parcels.length,2);
});
test('尾号不当完整单号，相同尾号不同地点不能跨平台误合并；不明公司多匹配需要补信息',()=>{
  const first=addParcel(empty(),{...smsDraft,trackingNumber:'1234'},catalog);
  assert.equal(addParcel(first,{...smsDraft,trackingNumber:'1234',station:'另一测试地点',pickupCode:'9-9-9999',smsOriginal:'【顺丰】另一测试地点的通知，取件码9-9-9999，尾号1234。'},catalog).parcels.length,2);
  const two=[{...first.parcels[0],trackingNumber:'SHARED0001',carrier:'顺丰'},{...first.parcels[0],id:'other',trackingNumber:'SHARED0001',carrier:'中通'}];
  assert.throws(()=>matchParcel({...smsDraft,carrier:'',trackingNumber:'SHARED0001'},two),/补全/);
});
test('历史重复完整运单归并，保留各平台码和手动已取状态',()=>{
  const one=addParcel(empty(),smsDraft,catalog).parcels[0];
  const result=coalesceParcels([one,{...one,id:'other',providerID:'tuxi',pickupCode:'R-001',source:'tuxi-web',collectedAt:new Date().toISOString()}]);
  assert.equal(result.length,1);assert.ok(result[0].collectedAt);assert.equal(pickupCredentials(result[0]).length,2);
});
test('已取记录删除后隐藏并清除短信原文，重复导入与延迟官方快照不能复活',()=>{
  const first=addParcel(empty(),smsDraft,catalog);const collected=toggleCollected(first,first.parcels[0].id);
  const removed=deleteCollected(collected,collected.parcels[0].id);
  assert.equal(filterParcels(removed,catalog,{collected:true}).length,0);assert.equal(removed.parcels[0].smsOriginal,null);
  assert.throws(()=>addParcel(removed,smsDraft,catalog),/已删除/);
  const synced=mergeOfficialSnapshot(removed,{state:'ready',expectedCount:1,readAt:new Date().toISOString(),parcels:[{...draft,providerID:'taobao'}]});
  assert.equal(filterParcels(synced,catalog).length,0);assert.equal(filterParcels(synced,catalog,{collected:true}).length,0);
});
test('没有完整单号的短信删除原文后，短期重复导入仍被去重指纹拦截',()=>{
  const incoming={...smsDraft,trackingNumber:''};
  const first=addParcel(empty(),incoming,catalog),collected=toggleCollected(first,first.parcels[0].id);
  const removed=deleteCollected(collected,first.parcels[0].id);
  assert.ok(removed.parcels[0].smsFingerprint);assert.equal(removed.parcels[0].smsOriginal,null);
  assert.throws(()=>addParcel(removed,incoming,catalog),/已删除/);
});
test('损坏的原文或来源凭证必须拒绝读取，不能覆盖存档',()=>{
  const first=addParcel(empty(),smsDraft,catalog);
  assert.throws(()=>validateSavedState({...first,parcels:first.parcels.map(p=>({...p,smsOriginal:42}))},catalog),/损坏/);
  assert.throws(()=>validateSavedState({...first,parcels:first.parcels.map(p=>({...p,credentials:[{}]}))},catalog),/损坏/);
});
test('单号导入在待到站显示，不伪造取件码或加入待取数量；重复导入给出结果',()=>{
  const first=addTracking(empty(),{trackingNumber:' sf0000000001 ',carrier:'顺丰'});
  assert.equal(filterWatching(first).length,1);assert.equal(filterParcels(first,catalog).length,0);
  assert.equal(first.parcels[0].pickupCode,'');assert.equal(first.parcels[0].station,'');
  const duplicate=addTracking(first,{trackingNumber:'SF0000000001',carrier:'顺丰速运'});
  assert.equal(duplicate.parcels.length,1);assert.equal(duplicate.lastImportWasDuplicate,true);
  assert.equal(validateSavedState(JSON.parse(JSON.stringify(first)),catalog).parcels.length,1);
});
test('待到站记录收到官方完整取件信息时合并为同一包裹',()=>{
  const first=addTracking(empty(),{trackingNumber:'SF00001X',carrier:'顺丰'});
  const next=mergeOfficialSnapshot(first,{state:'ready',expectedCount:1,readAt:new Date().toISOString(),parcels:[{...draft,trackingNumber:'SF00001X',providerID:'taobao'}]});
  assert.equal(next.parcels.length,1);assert.equal(next.parcels[0].id,first.parcels[0].id);
  assert.equal(filterWatching(next).length,0);assert.equal(filterParcels(next,catalog).length,1);assert.equal(next.parcels[0].pickupCode,draft.pickupCode);
});
test('短信补全待到站包裹时保留记录标识，增加原文并移动到待取',()=>{
  const incoming={...smsDraft,trackingNumber:'SF0000001',smsOriginal:smsDraft.smsOriginal.replace('SF00001','SF0000001')};
  const first=addTracking(empty(),{trackingNumber:incoming.trackingNumber,carrier:incoming.carrier});
  const next=addParcel(first,incoming,catalog);
  assert.equal(next.parcels.length,1);assert.equal(next.parcels[0].id,first.parcels[0].id);
  assert.equal(filterWatching(next).length,0);assert.equal(filterParcels(next,catalog).length,1);assert.equal(next.parcels[0].smsOriginal,incoming.smsOriginal);
});
test('空官方快照不删除单号导入记录，已存在待取件不退回待到站',()=>{
  const first=addTracking(empty(),{trackingNumber:'SF0000000001',carrier:'顺丰'});
  const next=mergeOfficialSnapshot(first,{state:'ready',expectedCount:0,readAt:new Date().toISOString(),parcels:[]});
  assert.equal(filterWatching(next).length,1);
  const incoming={...smsDraft,trackingNumber:'SF0000001',smsOriginal:smsDraft.smsOriginal.replace('SF00001','SF0000001')};
  const ready=addParcel(empty(),incoming,catalog);
  const duplicate=addTracking(ready,{trackingNumber:incoming.trackingNumber,carrier:incoming.carrier});
  assert.equal(filterWatching(duplicate).length,0);assert.equal(filterParcels(duplicate,catalog).length,1);
});

test('淘宝清单清空后恢复已取记录，刷新和重新读取存档仍保留待取，直到再次标记已取',()=>{
  const snapshot={state:'ready',expectedCount:1,readAt:new Date().toISOString(),parcels:[{...draft,providerID:'taobao'}]};
  const arrived=mergeOfficialSnapshot(empty(),snapshot),id=arrived.parcels[0].id;
  const emptySnapshot={...snapshot,expectedCount:0,parcels:[]};
  const cleared=mergeOfficialSnapshot(arrived,emptySnapshot);
  assert.equal(filterParcels(cleared,catalog,{collected:true}).length,1);
  assert.equal(cleared.parcels[0].collectionConfirmedBySync,true);
  const restored=toggleCollected(cleared,id);
  assert.equal(filterParcels(restored,catalog).length,1);
  assert.equal(filterParcels(restored,catalog,{collected:true}).length,0);
  assert.equal(restored.parcels[0].collectionConfirmedBySync,null);
  assert.equal(restored.parcels[0].inLatestOfficialSnapshot,false);
  assert.equal(pickupCredentials(restored.parcels[0])[0].isCurrent,false);
  const saved=validateSavedState(JSON.parse(JSON.stringify(restored)),catalog);
  const refreshed=mergeOfficialSnapshot(mergeOfficialSnapshot(saved,snapshot),emptySnapshot);
  assert.equal(refreshed.parcels.length,1);
  assert.equal(filterParcels(refreshed,catalog)[0].id,id);
  const done=mergeOfficialSnapshot(toggleCollected(refreshed,id),snapshot);
  assert.equal(filterParcels(done,catalog).length,0);
  assert.equal(filterParcels(done,catalog,{collected:true}).length,1);
  assert.equal(done.parcels[0].collectionConfirmedBySync,null);
  assert.equal(filterParcels(mergeOfficialSnapshot(arrived,emptySnapshot),catalog).length,0);
});

test('部分包裹取走只归档缺失件，同件其他官方来源仍待取则保留；旧版隐藏件可重新归档',()=>{
  const row={...draft,providerID:'taobao'};
  const snapshot={state:'ready',expectedCount:2,readAt:new Date().toISOString(),parcels:[row,{...row,trackingNumber:'SF00002'}]};
  const arrived=mergeOfficialSnapshot(empty(),snapshot);
  const next=mergeOfficialSnapshot(arrived,{...snapshot,expectedCount:1,parcels:[row]});
  assert.deepEqual(filterParcels(next,catalog).map(p=>p.trackingNumber),['SF00001']);
  assert.deepEqual(filterParcels(next,catalog,{collected:true}).map(p=>p.trackingNumber),['SF00002']);
  const archived=next.parcels.find(p=>p.trackingNumber==='SF00002');
  const repeated=mergeOfficialSnapshot(next,{...snapshot,expectedCount:0,parcels:[]});
  assert.equal(repeated.parcels.find(p=>p.id===archived.id).collectedAt,archived.collectedAt);
  const shared=addParcel(arrived,{...draft,providerID:'tuxi'},catalog);
  shared.parcels.find(p=>p.trackingNumber===row.trackingNumber).credentials.push({providerID:'tuxi',station:draft.station,pickupCode:'R-001',source:'tuxi-web',isCurrent:true,lastSeenAt:snapshot.readAt});
  assert.equal(filterParcels(mergeOfficialSnapshot(shared,{...snapshot,expectedCount:0,parcels:[]}),catalog).length,1);
  const hidden={...arrived,parcels:arrived.parcels.map(p=>({...p,inLatestOfficialSnapshot:false,credentials:pickupCredentials(p).map(c=>({...c,isCurrent:false}))}))};
  assert.equal(filterParcels(hidden,catalog).length,0);
  assert.equal(filterParcels(hidden,catalog,{collected:true}).length,0);
  const recovered=mergeOfficialSnapshot(hidden,{...snapshot,expectedCount:0,parcels:[]});
  assert.equal(filterParcels(recovered,catalog,{collected:true}).length,2);
});

test('官方仍有包裹时恢复，之后空清单也不撤销手动操作；删除记录不能恢复',()=>{
  const snapshot={state:'ready',expectedCount:1,readAt:new Date().toISOString(),parcels:[{...draft,providerID:'taobao'}]};
  const arrived=mergeOfficialSnapshot(empty(),snapshot),id=arrived.parcels[0].id;
  const collected=toggleCollected(arrived,id);
  const restored=toggleCollected(collected,id);
  assert.equal(filterParcels(mergeOfficialSnapshot(restored,{...snapshot,expectedCount:0,parcels:[]}),catalog).length,1);
  const removed=deleteCollected(collected,id);
  assert.deepEqual(toggleCollected(removed,id).parcels,removed.parcels);
});
test('单号导入拒绝手机号、短验证码、纯字母和多行单号',()=>{
  for(const number of ['13800000000','123456','PASSWORD','SF123456789012\nJD123456789012'])assert.throws(()=>addTracking(empty(),{trackingNumber:number,carrier:''}));
});
