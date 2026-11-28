const fs=require('node:fs'),{spawnSync}=require('node:child_process');
const result=spawnSync('git',['diff','--cached','--name-only','-z'],{encoding:'utf8'});
if(result.status!==0){console.error('Initialize Git and stage files before running the staged-file check.');process.exit(1);}
const protectedPath=file=>/(^|\/)(?:\.env(?:\..*)?|\.postgres-data|node_modules|backups?|backup[^/]*)(?:\/|$)/i.test(file)&&file!=='.env.example'||/\.(?:db(?:-.*)?|sqlite(?:3)?|log|pem|key|pfx)$/i.test(file)||/(^|\/)(?:before-.*\.json|postgres-migration-report\.json)$/.test(file);
const blocked=result.stdout.split('\0').filter(Boolean).filter(file=>file!=='tools/backup-postgres.cjs'&&protectedPath(file));
if(blocked.length){console.error('Unstage protected files before committing:\n'+blocked.join('\n'));process.exit(1);}
console.log('Staged filenames contain no known secret, database, or backup paths. Review git diff --cached as well; this is not a full secret scanner.');
