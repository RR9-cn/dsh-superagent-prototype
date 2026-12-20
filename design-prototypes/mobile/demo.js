const btn=(action,body,cls='',name='')=>`<button data-do="${action}" class="${cls}" ${name?'aria-label="'+name+'"':''}>${body}</button>`
const rows=[
  ['视频切片异常','视频已生成，等你定修复范围','两段视频都已切好。上传成功后，进度弹窗仍停在屏幕上，手动关闭后能看到结果。','先修弹窗自动关闭，还是一起调整失败重试？','视频项目群','小林',[
    ['10:18','已核对两条处理记录，切片均成功。'],
    ['10:06','复现了弹窗停留的问题，切片完成后页面没有自动刷新。'],
    ['09:42','排查了上传记录，两段视频都已上传成功。'],
    ['09:36','上传后一直显示切片中，手动关闭才看到结果。']]],
  ['官网扫码下载页','iOS 已通过，还在验证安卓','二维码已指向新版下载页。iPhone 已验证通过，安卓还剩两款机型待测。','接下来核对两款安卓手机上的下载和安装流程。','产品群','小周',[
    ['10:23','iPhone 扫码后已打开中国区商店。'],['10:11','生产下载地址已更新，原二维码继续使用。'],['09:50','官网扫码后跳到了错误的商店区域。']]],
  ['订单导出超时','分批导出已跑通，等数据组复核','五万行订单已分批导出，文件能正常打开。数据组还需要核对总行数。','等数据组确认是否有漏行或重复。','数据组','王磊',[
    ['10:12','已将核对结果交给数据组复查。'],['09:50','五万行订单已全部生成文件。'],['09:28','导出大批订单时页面超时。']]],
  ['商户后台登录','登录已恢复，正在观察稳定性','测试环境已恢复登录，暂未再次出现跳回首页的情况。','继续观察会话是否会提前过期。','商户服务群','小陈',[
    ['10:03','连续三次登录成功。'],['09:41','已更新测试环境的回调配置。'],['09:23','有商户反馈登录后跳回首页。']]]
]
const stages={need:['需要你','why'],work:['推进中','progress'],wait:['等回复','waiting']}
let scene='now'
const offline=()=>scene==='offline'
const time=()=>({now:'10:26',next:'10:31',done:'10:42',offline:'10:26',empty:'10:42'})[scene]
function snapshot(){
  if(scene==='empty')return []
  return rows.map(([title,brief,summary,next,group,person,events],id)=>{
    let stage=['need','work','wait','work'][id]
    if(scene==='next'&&id===0){
      stage='work';brief='已定范围，正在验证弹窗自动关闭'
      summary='你在电脑上确认了先修弹窗。自动关闭逻辑已调整，正在用两段视频复测。'
      next='验证上传完成后弹窗能自行关闭，失败重试保持原样。'
      events=[['10:30','开始复测弹窗自动关闭。'],['10:28','确认先修弹窗，暂不改动失败重试。','你 · 电脑端'],...events]
    }
    if(scene==='done'&&id===1){
      brief='还剩一款安卓机型待验证';summary='iPhone 和第一款安卓手机已验证通过，最后一款机型正在测试。'
      next='核对最后一款安卓手机上的安装流程。'
      events=[['10:39','首款安卓手机扫码下载成功。'],...events]
    }
    return {id,title,brief,summary,next,group,person,events,stage,at:events[0][0]}
  }).filter(m=>scene!=='done'||m.id!==0).sort((a,b)=>Number(b.stage==='need')-Number(a.stage==='need')||b.at.localeCompare(a.at))
}
