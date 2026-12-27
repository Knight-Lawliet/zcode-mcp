export async function quota(signal,request=fetch,key=process.env.ZCODE_BIGMODEL_QUOTA_KEY){
  if(!key) return {status:'unavailable',reason:'未配置 ZCODE_BIGMODEL_QUOTA_KEY，不读取桌面端登录凭据'};
  try{
    const res=await request('https://open.bigmodel.cn/api/monitor/usage/quota/limit',{
      headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});
    if(!res.ok) return {status:'unavailable',http_status:res.status};
    const data=await res.json();
    if(!data.success||!Array.isArray(data.data?.limits)||!data.data.limits.length) return {status:'unavailable'};
    const limits=data.data.limits.slice(0,12).map(l=>Object.fromEntries(
      ['unit','number','remaining','percentage','currentValue','nextResetTime'].filter(k=>Number.isFinite(l[k])).map(k=>[k,l[k]])));
    return {status:'ok',source:'BigModel API key',limits};
  }catch{return {status:'unavailable',reason:'额度查询失败或超时'}}
}
