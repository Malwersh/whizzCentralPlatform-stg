// Shared branch catalog contract. Prices are IQD; customer selections contain IDs only.
export const MAX_BRANCH_OPTION_UNITS = 40;
type Row=Record<string,any>;
const invalid=():never=>{throw Object.assign(Error('INVALID_BRANCH_PRODUCT_OPTIONS'),{statusCode:400});};
function exact(v:any,fields:string[],optional:string[]=[]):void {
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!fields.includes(k)&&!optional.includes(k))||fields.some(k=>!Object.prototype.hasOwnProperty.call(v,k)))invalid();
}
const id=(v:any)=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
const validPrice=(v:any)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1e9&&/^\d+(?:\.\d{1,3})?$/.test(String(v));
const label=(v:any)=>typeof v==='string'&&v.trim().length>0&&v.length<=150;
export function readBranchProductOptions(value:any):Row[]{
 if(!Array.isArray(value)||value.length>20)invalid();
 const groups=new Set();
 for(const group of value){
  exact(group,['id','title','required','maxSelections','options']);
  if(!id(group.id)||groups.has(group.id)||!label(group.title)||typeof group.required!=='boolean'||!Number.isSafeInteger(group.maxSelections)||group.maxSelections<1||!Array.isArray(group.options)||!group.options.length||group.options.length>40||group.maxSelections>group.options.length)invalid();
  groups.add(group.id);const choices=new Set();
  for(const option of group.options){
   exact(option,['id','name','extraPrice','isAvailable'],['includedQuantity','maxQuantity','extraUnitPrice']);
   const {includedQuantity, maxQuantity, extraUnitPrice}=option;
   if ((includedQuantity!==undefined || maxQuantity!==undefined || extraUnitPrice!==undefined) &&
       (!Number.isSafeInteger(includedQuantity) ||
        (Object.prototype.hasOwnProperty.call(option,'maxQuantity') &&
          (!Number.isSafeInteger(maxQuantity) || maxQuantity<2 || maxQuantity>MAX_BRANCH_OPTION_UNITS)) ||
        includedQuantity<0 || includedQuantity>(maxQuantity??MAX_BRANCH_OPTION_UNITS) ||
        !validPrice(extraUnitPrice) || option.extraPrice!==(includedQuantity>0?0:extraUnitPrice))) invalid();
   if(!id(option.id)||choices.has(option.id)||!label(option.name)||typeof option.isAvailable!=='boolean'||!validPrice(option.extraPrice))invalid();
   choices.add(option.id);
  }
 }
 if(Buffer.byteLength(JSON.stringify(value))>50000)invalid();
 return JSON.parse(JSON.stringify(value));
}
export function readBranchOptionSelection(value:any):Record<string,string[]>{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>20)invalid();
 const detached:Record<string,string[]>={};
 for(const [group,choices] of Object.entries(value)){
  if(!id(group)||!Array.isArray(choices)||choices.length>MAX_BRANCH_OPTION_UNITS||choices.some(v=>!id(v)))invalid();
  Object.defineProperty(detached,group,{value:[...(choices as string[])].sort(),enumerable:true});
 }
 return detached;
}
