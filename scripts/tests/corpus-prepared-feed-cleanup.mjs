import assert from 'node:assert/strict';
import {unlink,writeFile} from 'node:fs/promises';

/** A failed Docker check must never retain the temporary credential file, or
 * cause a guessed container to be stopped. Diagnostics contain stage names only. */
export async function cleanupPreparedFeedDrill({clients,containerId,containerName,envPath,reportPath,report,docker}) {
  const failed=[];
  const closed=await Promise.allSettled(clients.filter(Boolean).map(client=>Promise.resolve().then(()=>client.end())));
  if(closed.some(value=>value.status==='rejected'))failed.push('database-connections');
  try {
    if(containerId){
      const inspect=JSON.parse(docker('inspect',containerId))[0];
      assert.equal(inspect.Id,containerId);assert.equal(inspect.Name,'/'+containerName);
      assert.equal(inspect.Config.Image,'postgres:17-bookworm');
      assert.deepEqual(inspect.HostConfig.Tmpfs,{'/var/lib/postgresql/data':'rw,size=512m'});
      assert.equal(inspect.Mounts.filter(value=>value.Type==='volume'||value.Type==='bind').length,0);
      docker('stop',containerId);
      assert.equal(docker('ps','-a','--no-trunc','--filter','id='+containerId,'--format','{{.ID}}'),'');
      report.containerRemoved=true;
    }
  }catch{failed.push('owned-container');}
  finally {
    try{await unlink(envPath);report.testCredentialsDestroyed=true;}
    catch(error){if(error.code==='ENOENT')report.testCredentialsDestroyed=true;else failed.push('temporary-credentials');}
    if(failed.length){report.status='failed';report.cleanupFailures=failed;}
    await writeFile(reportPath,JSON.stringify(report,null,2));
  }
  if(failed.length)throw new Error('Prepared feed drill cleanup failed: '+failed.join(', ')+'.');
}
