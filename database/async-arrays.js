async function asyncMap(values, callback) { const result=[]; for(let i=0;i<values.length;i++) result.push(await callback(values[i],i,values)); return result; }
async function asyncFilter(values, callback) { const result=[]; for(let i=0;i<values.length;i++) if(await callback(values[i],i,values)) result.push(values[i]); return result; }
async function asyncFind(values, callback) { for(let i=0;i<values.length;i++) if(await callback(values[i],i,values)) return values[i]; }
async function asyncSome(values, callback) { for(let i=0;i<values.length;i++) if(await callback(values[i],i,values)) return true; return false; }
async function asyncEvery(values, callback) { for(let i=0;i<values.length;i++) if(!await callback(values[i],i,values)) return false; return true; }
async function asyncForEach(values, callback) { for(let i=0;i<values.length;i++) await callback(values[i],i,values); }
async function asyncReduce(values, callback, initial) { let result=initial; for(let i=0;i<values.length;i++)result=await callback(result,values[i],i,values);return result; }
module.exports={asyncMap,asyncFilter,asyncFind,asyncSome,asyncEvery,asyncForEach,asyncReduce};
