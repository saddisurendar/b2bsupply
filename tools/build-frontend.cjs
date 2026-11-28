const fs=require('node:fs'),path=require('node:path');
const PUBLIC_ASSETS=['receipt-confirmations-ui.js','app.js','dashboard-session.js','order-request-ui.js','supplier-connections-ui.js','supplier-portal.js','styles.css','supplier-portal.css','logo.png'];
function buildFrontend(output=path.join(__dirname,'..','dist')){
 const root=path.resolve(__dirname,'..'),destination=path.resolve(output);
 if(destination===root||!destination.startsWith(root+path.sep))throw new Error('Frontend output must be a subdirectory of this project.');
 fs.mkdirSync(destination,{recursive:true});
 for(const entry of fs.readdirSync(destination,{withFileTypes:true}))if(!entry.isFile()||!PUBLIC_ASSETS.includes(entry.name))throw new Error('Unexpected frontend output entry: '+entry.name+'. Build stopped without deleting it.');
 // Do not copy the workspace recursively: it contains databases, secrets and backups.
 for(const file of PUBLIC_ASSETS)fs.copyFileSync(path.join(root,file),path.join(destination,file));
 console.log('Frontend assets built in '+path.relative(root,destination)+'. HTML and /api routes are supplied by the backend through Render rewrites.');
 return PUBLIC_ASSETS;
}
if(require.main===module)buildFrontend();module.exports={buildFrontend,PUBLIC_ASSETS};
