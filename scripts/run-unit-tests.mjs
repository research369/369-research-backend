import {spawnSync} from 'node:child_process';
import {unitTests,allTests,dedicated} from './ci-test-manifest.mjs';

console.log(`Test partition: ${unitTests.length} unit files; ${allTests.length-unitTests.length} dedicated fixture files. No files omitted.`);
if(process.argv.includes('--list')) {
  console.log(JSON.stringify({unit:unitTests,fixtures:Object.fromEntries(dedicated)},null,2));
  process.exit(0);
}
const env={PATH:process.env.PATH,HOME:process.env.HOME,LANG:'C.UTF-8',TZ:'UTC',NODE_ENV:'test',
  DATABASE_URL:'',RAILWAY_DB_URL:'',DOTENV_CONFIG_PATH:'/dev/null',
  RESEND_API_KEY:'',RESEND_WEBHOOK_SECRET:'',BUNQ_API_KEY:'',
  DHL_API_KEY:'',DHL_TRACKING_API_KEY:'',DHL_BUSINESS_USERNAME:'',DHL_BUSINESS_PASSWORD:'',
  WAWI_INTERNAL_KEY:'',ADMIN_PASSWORD:''};
const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--import','tsx','--test',...unitTests],{env,stdio:'inherit'});
if(result.error) throw result.error;
process.exit(result.status??1);
