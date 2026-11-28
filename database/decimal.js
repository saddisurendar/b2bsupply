const Decimal=require('decimal.js');Decimal.set({precision:40,rounding:Decimal.ROUND_HALF_UP});
const value=x=>new Decimal(x||0);const number=x=>Number(x.toDecimalPlaces(8).toString());
module.exports={decimalMultiply:(a,b)=>number(value(a).mul(value(b))),decimalDivide:(a,b)=>number(value(a).div(value(b))),decimalAdd:(a,b)=>number(value(a).add(value(b))),decimalSubtract:(a,b)=>number(value(a).sub(value(b)))};
