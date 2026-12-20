// A seeded landscape keeps the launcher illustration stable across renders.
function landscape() {
  const c=document.createElement('canvas'), p=c.getContext('2d')
  c.width=800;c.height=1640
  let seed=17
  const random=()=> (seed=seed*16807%2147483647)/2147483647
  const sky=p.createLinearGradient(0,0,0,1260)
  ;['#658599','#b1c5cb','#ffddbc','#f8ede0'].forEach((color,i)=>sky.addColorStop(i/3,color))
  p.fillStyle=sky;p.fillRect(0,0,800,1640)
  p.fillStyle='#fffae4';p.beginPath();p.arc(596,868,55,0,Math.PI*2);p.fill()
  for(let k=0;k<7;k++){
    const color=['#d8bdac','#b7afa5','#92a3a4','#708a91','#456674','#26485b','#112f40'][k]
    const fog=p.createLinearGradient(0,870+k*97,0,1140+k*97)
    fog.addColorStop(0,color);fog.addColorStop(1,k>4?'#102e3b':'#ded4c5')
    let wobble=0
    for(let x=0;x<800;x++){
      wobble=.96*wobble+random()*5-2.5
      const y=951+k*92+Math.sin(x/195+k*3.5)*79+Math.sin(x/76+k)*25+Math.cos(x/26)*7+wobble
      p.fillStyle=fog;p.fillRect(x,y,1,1640-y)
      if(k<3||random()>.24)continue
      const h=(random()**3+.14)*[0,0,0,12,30,77,185][k]
      p.fillStyle=color
      for(let j=0;j<h;j++){
        const w=j*(.03+random()*.135)
        p.fillRect(x-w,y-h+j,w*2+1,2)
      }
    }
  }
  const frame=p.getImageData(0,0,800,1640)
  for(let i=0;i<frame.data.length;i+=4){
    const grain=random()*11-5
    for(let j=0;j<3;j++)frame.data[i+j]+=grain
  }
  p.putImageData(frame,0,0)
  document.body.style.setProperty('--paper','url('+c.toDataURL('image/jpeg',.91)+')')
}
landscape()
