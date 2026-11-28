function isAllowedOrigin(request){
 if(!request.headers.origin)return true;
 const protocol=request.socket.encrypted?'https':'http';
 const configured=process.env.APP_PUBLIC_URL?new URL(process.env.APP_PUBLIC_URL):null;
 if(configured){if(request.headers.origin===configured.origin)return true;const incoming=new URL(protocol+'://'+request.headers.host);return ['127.0.0.1','localhost'].includes(configured.hostname)&&['127.0.0.1','localhost'].includes(incoming.hostname)&&incoming.port===configured.port&&request.headers.origin===incoming.origin;}
 return request.headers.origin===protocol+'://'+request.headers.host;
}
module.exports={isAllowedOrigin};
