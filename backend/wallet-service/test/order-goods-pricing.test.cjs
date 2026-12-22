const {test}=require('node:test');const assert=require('node:assert/strict');
const {GetCommand}=require('@aws-sdk/lib-dynamodb');
const {createStagingOrderGoodsPricing:create,planCappedUnitDiscount}=require('../dist/orderGoodsPricing');
const {parseIqd:m,formatIqd}=require('../dist/money');
function product(productId='p1',price=2500){return {productId,businessId:'branch1',name:'منتج',description:'',price,categoryId:'cat1',isAvailable:true,updatedAt:'same-time'};}
function selection(items=[{productId:'p1',quantity:2}]){return {branchId:'branch1',items};}
function setup(products=[product()],category={categoryId:'cat1',isActive:true},hook){const calls=[];const reader=create({db:{async send(c){calls.push(c);if(hook)await hook(c);return {Item:structuredClone(c.input.TableName==='WhizzMerchants_Categories'?category:products.find(p=>p.productId===c.input.Key.productId))};}}});return {...reader,calls};}
const rejects=(p,code)=>assert.rejects(p,e=>e.code===code);
test('existing branch product IQD price is converted once and used with selected quantity',async()=>{
 const r=setup(),out=await r.price(selection());assert.equal(formatIqd(out.goodsGross),'5000');assert.deepEqual(out.lines[0].unitPrice,m('2500'));
 assert.equal(out.lines[0].unitPrice.minorAmount,2500000);assert.equal(out.performsWrites,false);assert.equal(out.completeFinancialSnapshot,false);
 assert.equal(out.requiresAtomicComposition,true);assert.equal(out.requiresBranchAndAccountGuards,true);
 assert.equal(r.calls.length,3);for(const c of r.calls){assert.ok(c instanceof GetCommand);assert.equal(c.input.ConsistentRead,true);assert.equal(c.input.IndexName,undefined);}
 assert.deepEqual(r.calls[1].input.Key,{productId:'p1'});assert.equal(r.calls[1].input.TableName,'WhizzMerchants_Products');
 assert.equal(out.name,undefined);assert.equal(out.lines[0].name,undefined);
});
test('decimal product prices preserve three decimals and never use binary multiplication rounding',async()=>{
 for(const price of [0.001,0.1,2500.125]){const out=await setup([product('p1',price)]).price(selection());assert.equal(out.goodsGross.minorAmount,m(String(price)).minorAmount*2);}
 for(const price of [0,-1,NaN,Infinity,'2500',0.0001,1000000001])await rejects(setup([product('p1',price)]).price(selection()),'GOODS_PRICING_UNSUPPORTED');
});
test('only server selectors are allowed; client prices, totals, modifiers and table selection fail before reads',async()=>{
 const r=setup();for(const input of [null,{...selection(),price:1},{...selection(),table:'other'},selection([{productId:'p1',quantity:2,unitPrice:1}]),selection([{productId:'p1',quantity:2,modifiers:[]}]),selection([{productId:'p1',quantity:2,total:1}])])await rejects(r.price(input),'INVALID_GOODS_SELECTION');assert.equal(r.calls.length,0);
});
test('all selectors are validated before I/O, with unique products and bounded integer quantities',async()=>{
 const r=setup();for(const items of [[],Array.from({length:41},(_,i)=>({productId:'p'+i,quantity:1})),[{productId:'p1',quantity:1},{productId:'p1',quantity:1}],[{productId:'p1',quantity:1},{productId:'bad/path',quantity:1}],...[0,-1,1.5,1001,'1'].map(quantity=>[{productId:'p1',quantity}])])await rejects(r.price(selection(items)),'INVALID_GOODS_SELECTION');assert.equal(r.calls.length,0);
});
test('missing, foreign and unavailable products never fall back to client prices or catalog defaults',async()=>{
 for(const p of [null,{...product(),businessId:'other'},{...product(),isAvailable:false},{...product(),isAvailable:undefined}])await rejects(setup(p?[p]:[]).price(selection()),'GOODS_UNAVAILABLE');
});
test('advanced and unknown product schemas are rejected rather than dropping stock or pricing constraints',async()=>{
 for(const patch of [{stock:null},{options:[]},{sizes:[]},{unit:'kg'},{salePrice:100},{modifiers:[]},{isDeleted:false},{futurePricing:{base:1}}])await rejects(setup([{...product(),...patch}]).price(selection()),'GOODS_PRICING_UNSUPPORTED');
});
test('shared category is read/fenced once for several products, with no duplicate transaction targets',async()=>{
 const out=await setup([product(),product('p2',1000)]).price(selection([{productId:'p1',quantity:2},{productId:'p2',quantity:3}]));
 assert.equal(formatIqd(out.goodsGross),'8000');assert.equal(out.conditions.length,3);
 assert.equal(new Set(out.conditions.map(c=>c.ConditionCheck.TableName+JSON.stringify(c.ConditionCheck.Key))).size,3);
});
test('inactive, foreign and missing categories block pricing, shared legacy category remains supported',async()=>{
 for(const c of [null,{categoryId:'cat1',isActive:false},{categoryId:'cat1',is_active:false},{categoryId:'cat1',businessId:'other'},{categoryId:'cat1',isActive:'true'}])await rejects(setup([product()],c).price(selection()),'GOODS_UNAVAILABLE');
 const out=await setup([product()],{categoryId:'cat1'}).price(selection());assert.equal(formatIqd(out.goodsGross),'5000');
});
test('conditions compare actual price/availability and absence of advanced schema fields even with unchanged timestamp',async()=>{
 const out=await setup().price(selection()),c=out.conditions[0].ConditionCheck;
 for(const f of ['price','businessId','categoryId','isAvailable','updatedAt']){const a=Object.keys(c.ExpressionAttributeNames).find(k=>c.ExpressionAttributeNames[k]===f);assert.ok(c.ConditionExpression.includes(a+' = :g'+a.slice(2)));}
 for(const f of ['stock','options','salePrice','deletedAt']){const a=Object.keys(c.ExpressionAttributeNames).find(k=>c.ExpressionAttributeNames[k]===f);assert.ok(c.ConditionExpression.includes(`attribute_not_exists(${a})`));}
 const priceAlias=Object.keys(c.ExpressionAttributeNames).find(k=>c.ExpressionAttributeNames[k]==='price');assert.equal(c.ExpressionAttributeValues[':g'+priceAlias.slice(2)],2500);
});
test('a storage failure for product or category returns no partial proposal and exposes no backend details',async()=>{
 for(const failAt of [1,2]){let count=0;const r=create({db:{async send(){if(++count===failAt)throw new Error('secret');return {Item:product()};}}});await rejects(r.price(selection()),'GOODS_PRICING_UNAVAILABLE');}
});
test('caller mutation during reads cannot change subsequent product/quantity/branch selectors',async()=>{
 const input=selection([{productId:'p1',quantity:2},{productId:'p2',quantity:3}]);let changed=false;
 const r=setup([product(),product('p2',1000)],{categoryId:'cat1'},async()=>{if(!changed){changed=true;input.branchId='other';input.items[1].productId='other';input.items[1].quantity=999;}});
 const out=await r.price(input);assert.equal(out.branchId,'branch1');assert.equal(formatIqd(out.goodsGross),'8000');assert.equal(out.lines[1].productId,'p2');
});
test('reordered selections keep the same financial fingerprint and safe subtotal limits reject overflow',async()=>{
 const r=setup([product(),product('p2',1000)]),a=[{productId:'p1',quantity:2},{productId:'p2',quantity:3}];
 assert.equal((await r.price(selection(a))).fingerprint,(await r.price(selection([...a].reverse()))).fingerprint);
 const products=Array.from({length:40},(_,i)=>product('p'+i,1000000000));await rejects(setup(products).price(selection(products.map(p=>({productId:p.productId,quantity:1000})))),'GOODS_PRICING_UNSUPPORTED');
});

const optionProduct=()=>({...product(),optionGroups:[{id:'sides',title:'Sides',required:true,maxSelections:1,options:[{id:'salad',name:'Salad',extraPrice:250,isAvailable:true},{id:'rice',name:'Rice',extraPrice:500,isAvailable:false}]}]});
test('branch options use saved prices and fence the complete catalog in the order transaction',async()=>{
 const p=optionProduct(),out=await setup([p]).price(selection([{productId:'p1',quantity:2,selectedOptions:{sides:['salad']}}]));
 assert.deepEqual(out.lines[0].unitPrice,m('2750'));assert.deepEqual(out.goodsGross,m('5500'));
 const check=out.conditions[0].ConditionCheck,alias=Object.keys(check.ExpressionAttributeNames).find(k=>check.ExpressionAttributeNames[k]==='optionGroups');
 assert.ok(check.ConditionExpression.includes(alias+' = '));assert.deepEqual(check.ExpressionAttributeValues[':'+alias.slice(1)],p.optionGroups);
});
test('required, unknown, disabled and duplicate options never receive a price proposal',async()=>{
 for(const [selectedOptions,code] of [[{},'INVALID_GOODS_SELECTION'],[{sides:['rice']},'GOODS_UNAVAILABLE'],[{sides:['missing']},'GOODS_UNAVAILABLE'],[{other:['salad']},'INVALID_GOODS_SELECTION'],[{sides:['salad','salad']},'INVALID_GOODS_SELECTION'],[{sides:[{id:'salad',price:1}]},'INVALID_GOODS_SELECTION']]){
  await rejects(setup([optionProduct()]).price(selection([{productId:'p1',quantity:1,selectedOptions}])),code);
 }
});

test('different configurations share one catalog read and fence but retain distinct economic lines',async()=>{
 const p=optionProduct();p.optionGroups[0].options[1].isAvailable=true;
 const items=[{productId:'p1',quantity:1,selectedOptions:{sides:['salad']}},{productId:'p1',quantity:2,selectedOptions:{sides:['rice']}}];
 const r=setup([p]),out=await r.price(selection(items));
 assert.deepEqual(out.goodsGross,m('8750'));assert.deepEqual(out.lines.map(l=>l.unitPrice),[m('2750'),m('3000')]);
 assert.notEqual(out.lines[0].lineId,out.lines[1].lineId);
 assert.equal(r.calls.filter(c=>c.input.Key.productId).length,1);assert.equal(out.conditions.length,2);
 const reversed=await setup([p]).price(selection([...items].reverse()));
 assert.equal(out.fingerprint,reversed.fingerprint);
 assert.equal(out.lines[0].lineId,reversed.lines[1].lineId);
});
test('empty groups cannot disguise duplicate configurations',async()=>{
 const input=[{productId:'p1',quantity:1},{productId:'p1',quantity:1,selectedOptions:{empty:[]}}];
 const r=setup();await rejects(r.price(selection(input)),'INVALID_GOODS_SELECTION');assert.equal(r.calls.length,0);
});
test('published menu pricing reads and fences the same immutable version seen by the customer',async()=>{
 const calls=[],p={...product(),publishedCategory:{categoryId:'cat1',businessId:'branch1',isActive:true}};
 const out=await create({db:{async send(c){calls.push(c);if(c.input.TableName==='WhizzMerchants_Products')return {Item:product('p1',9999)};if(c.input.TableName==='WhizzMerchants_Categories')return {Item:{categoryId:'cat1',businessId:'branch1',isActive:true}};if(c.input.Key.sk==='MENU_VERSION#ACTIVE')return {Item:{publishedVersion:'v1',menuVersion:4}};if(c.input.Key.sk==='MENU_VERSION#v1#PRODUCT#p1')return {Item:{version:'v1',product:p}};return {};}}}).price(selection());
 assert.equal(formatIqd(out.goodsGross),'5000');assert.equal(calls.some(c=>c.input.TableName==='WhizzMerchants_Products'),true);assert.equal(calls.some(c=>c.input.TableName==='WhizzMerchants_Categories'),true);
 assert.equal(out.conditions[0].ConditionCheck.Key.sk,'MENU_VERSION#ACTIVE');assert.equal(out.conditions[1].ConditionCheck.Key.sk,'MENU_VERSION#v1#PRODUCT#p1');
});

test('published snapshot cannot resurrect deleted or unavailable live products',async()=>{
 for(const live of [undefined,{...product(),isAvailable:false},{...product(),deletedAt:'now'},{...product(),businessId:'other'}]){
 const r=create({db:{async send(c){if(c.input.Key.sk==='MENU_VERSION#ACTIVE')return {Item:{publishedVersion:'v1'}};if(c.input.TableName==='WhizzMerchants_Products')return {Item:live};return {Item:{version:'v1',product:product()}};}}});
 await rejects(r.price(selection()),'GOODS_UNAVAILABLE');
 }
});

test('tracked stock supports bounded inventory and sums configurations before quoting',async()=>{
 const p={...optionProduct(),stock:2};p.optionGroups[0].options[1].isAvailable=true;
 assert.equal((await setup([p]).price(selection([{productId:'p1',quantity:2,selectedOptions:{sides:['salad']}}]))).goodsGross.minorAmount,5500000);
 await rejects(setup([p]).price(selection([{productId:'p1',quantity:2,selectedOptions:{sides:['salad']}},{productId:'p1',quantity:1,selectedOptions:{sides:['rice']}}])),'GOODS_UNAVAILABLE');
});

test('published products with discovery classifications preserve server pricing',async()=>{
 const p={...product(),cuisineIds:['pizza'],publishedCategory:{categoryId:'cat1',categoryName:'بيتزا'}};
 const out=await setup([p]).price(selection());assert.deepEqual(out.goodsGross,m('5000'));
 await rejects(setup([{...p,salePrice:100}]).price(selection()),'GOODS_PRICING_UNSUPPORTED');
});

test('restaurant summary includes size and add-on quantities for each meal', async () => {
 const p = optionProduct();
 p.price = 4000;
 p.optionGroups[0].title = 'المشروبات';
 Object.assign(p.optionGroups[0].options[0], {
  name: 'بيبسي', extraPrice: 0, extraUnitPrice: 500, includedQuantity: 1
 });
 p.optionGroups.unshift({
  id: 'size', title: 'الحجم', required: true, maxSelections: 1,
  options: [
   {id: 'small', name: 'صغير', extraPrice: 0, isAvailable: true},
   {id: 'large', name: 'كبير', extraPrice: 2000, isAvailable: true},
  ],
 });
 const out = await setup([p]).price(selection([
  {productId: 'p1', quantity: 2, selectedOptions: {size: ['large'], sides: ['salad', 'salad', 'salad']}},
  {productId: 'p1', quantity: 1, selectedOptions: {size: ['small'], sides: ['salad']}},
 ]));
 assert.deepEqual(out.lines.map(line => line.optionSummary), [
  ['الحجم: كبير', 'المشروبات: بيبسي × 3'],
  ['الحجم: صغير', 'المشروبات: بيبسي × 1'],
 ]);
 assert.deepEqual(out.lines.map(line => line.unitPrice), [m('7000'), m('4000')]);
 assert.deepEqual(out.lines.map(line => line.quantity), [2, 1]);
});

test('included units are free per meal and quantities above the option limit are rejected', async () => {
 const p = optionProduct();
 Object.assign(p.optionGroups[0].options[0], {
  name: 'بيبسي', extraPrice: 0, extraUnitPrice: 1000, includedQuantity: 1, maxQuantity: 3
 });
 const reader = setup([p]);
 const items = count => [{productId:'p1', quantity:2, selectedOptions:{sides:Array(count).fill('salad')}}];
 const included = await reader.price(selection(items(1)));
 assert.deepEqual(included.goodsGross, m('5000'));
 const extra = await reader.price(selection(items(3)));
 assert.deepEqual(extra.lines[0].unitPrice, m('4500'));
 assert.deepEqual(extra.goodsGross, m('9000'));
 assert.deepEqual(extra.lines[0].optionSummary, ['Sides: بيبسي × 3']);
 assert.deepEqual(extra.lines[0].optionPrices, [{label:'Sides: بيبسي × 3',unitChargeMinor:2000000}]);
 assert.equal(included.lines[0].optionPrices[0].unitChargeMinor,0);
 assert.notEqual(included.lines[0].lineId, extra.lines[0].lineId);
 await rejects(reader.price(selection(items(4))), 'INVALID_GOODS_SELECTION');
});

test('without a restaurant limit the customer can select eight units and pays for seven', async () => {
 const p = optionProduct();
 Object.assign(p.optionGroups[0].options[0], {
  name: 'بيبسي', extraPrice: 0, extraUnitPrice: 500, includedQuantity: 1
 });
 const reader = setup([p]);
 const items = count => [{productId:'p1', quantity:1, selectedOptions:{sides:Array(count).fill('salad')}}];
 const out = await reader.price(selection(items(8)));
 assert.deepEqual(out.goodsGross, m('6000'));
 assert.deepEqual(out.lines[0].optionSummary, ['Sides: بيبسي × 8']);
 await rejects(reader.price(selection(items(41))), 'INVALID_GOODS_SELECTION');
});


test('capped unit discounts rank by actual saving, ignore paid options, and break ties by line identity',()=>{
 const line=(productId,lineId,unitPrice,quantity,optionCharge=0)=>({
  productId,lineId,quantity,unitPrice:m(unitPrice),optionPrices:[{unitChargeMinor:Number(optionCharge)*1000}],
 });
 const lines=[line('p1','b','1700',2),line('p1','a','1700',1),line('p2','options','5000',2,4500),
  line('other','not-eligible','5000',2)];
 const offer={type:'fixedAmount',calculationMode:'perItem',applicability:'specificItems',applicable_item_ids:['p1','p2'],
  value:2000,maxDiscountAmount:2600,unitDiscount:{version:1,maxUnits:2}};
 const result=planCappedUnitDiscount({lines},offer);
 assert.equal(result.amount,2500000);
 assert.deepEqual(result.weights,[
  {lineId:'a',unitWeightMinor:1500000,eligibleUnits:{firstUnit:1,quantity:1}},
  {lineId:'b',unitWeightMinor:1500000,eligibleUnits:{firstUnit:1,quantity:1}},
 ]);
 assert.deepEqual(planCappedUnitDiscount({lines:[...lines].reverse()},offer),result);
 const options=planCappedUnitDiscount({lines:[lines[2]]},offer);
 assert.equal(options.amount,1000000);
 assert.equal(options.weights[0].unitWeightMinor,500000);
});
