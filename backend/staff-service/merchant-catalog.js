'use strict';

const {GetCommand,QueryCommand}=require('@aws-sdk/lib-dynamodb');
const {allowed}=require('./catalog');

const fail=(code,status)=>Object.assign(Error(code),{status});
const label=(...values)=>values.find(value=>typeof value==='string'&&value.trim())?.trim()||'';
const deleted=item=>item.isDeleted===true||item.deletedAt!=null||item.deletionRequestId!=null;

async function route({db},actor,method,query){
 if(method!=='GET')throw fail('METHOD_NOT_ALLOWED',405);
 if(!allowed(actor,'products.read'))throw fail('PERMISSION_REQUIRED',403);
 const businessId=query?.businessId;
 if(typeof businessId!=='string'||!/^[a-zA-Z0-9._:#-]{1,150}$/.test(businessId))throw fail('INVALID_BUSINESS_ID',400);

 const {Item:branch}=await db.send(new GetCommand({
  TableName:'WhizzMerchants_Businesses',Key:{businessId},ConsistentRead:true,
 }));
 const hasBranchScope=actor.scope?.allRegions===true||
  (typeof branch?.regionId==='string'&&allowed(actor,'products.read',branch.regionId));
 if(!branch||deleted(branch)||!hasBranchScope)throw fail('BUSINESS_UNAVAILABLE',404);

 const products=[];
 let cursor;
 for(let page=0;page<10;page++){
  const result=await db.send(new QueryCommand({
   TableName:'WhizzMerchants_Products',IndexName:'BusinessIdIndex',
   KeyConditionExpression:'businessId = :branch',ExpressionAttributeValues:{':branch':businessId},
   Limit:100,ExclusiveStartKey:cursor,
  }));
  for(const product of result.Items||[]){
   if(product.businessId!==businessId||deleted(product)||!product.productId)continue;
   const price=product.price;
   products.push({
    productId:product.productId,
    name:label(product.name_ar,product.name,product.productName),
    description:label(product.description_ar,product.description),
    categoryId:label(product.categoryId,product.category_id),
    image_url:label(product.image_url,product.imageUrl),
    price:((typeof price==='number'||typeof price==='string'&&price.trim())&&Number.isFinite(Number(price))&&Number(price)>=0)?Number(price):null,
   });
  }
  cursor=result.LastEvaluatedKey;
  if(!cursor)break;
  if(page===9)throw fail('MERCHANT_CATALOG_TOO_LARGE',413);
 }

 const categoryIds=[...new Set(products.map(product=>product.categoryId).filter(Boolean))];
 const categories=Object.create(null);
 for(let offset=0;offset<categoryIds.length;offset+=12){
  await Promise.all(categoryIds.slice(offset,offset+12).map(async categoryId=>{
   const {Item:category}=await db.send(new GetCommand({
    TableName:'WhizzMerchants_Categories',Key:{categoryId},
   }));
   const categoryBusiness=category?.businessId||category?.business_id;
   if(category&&!deleted(category)&&(!categoryBusiness||categoryBusiness===businessId)){
    categories[categoryId]=label(category.name_ar,category.categoryName,category.name);
   }
  }));
 }
 return {products,categories};
}

module.exports={route};
