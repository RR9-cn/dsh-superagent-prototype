// Seeded vector landscape. The desktop is independent of the OS wallpaper.
function landscape() {
  let n = 177,
    rand = () => (n = (n * 16807) % 2147483647) / 2147483647
  const ridge = (base, amp, offset, color, trees = 0) => {
    const pts = []
    let forest = '',
      y = base
    for (let x = -10; x <= 1610; x += 3) {
      const fx = x / 1600
      y =
        base +
        amp *
          (Math.sin(fx * 5 + offset) +
            0.33 * Math.cos(fx * 12 + offset) +
            0.17 * Math.cos(fx * 22 + 3 * offset) +
            0.055 * Math.sin(fx * 73 + offset)) +
        (rand() - 0.5) * 5
      pts.push(x + ',' + y.toFixed(1))
      if (trees && rand() > 0.16) {
        const h = trees * (0.16 + rand() ** 3)
        forest +=
          '<use href="#pine" transform="translate(' +
          x +
          ' ' +
          (y + 5).toFixed(1) +
          ') scale(' +
          (h / 100).toFixed(2) +
          ')"/>'
      }
    }
    return (
      '<g fill="' + color + '"><polygon points="-10,1040 ' + pts.join(' ') + ' 1610,1040"/>' + forest + '</g>'
    )
  }
  return (
    '<svg class="land" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs><g id="pine"><polygon points="0,-100 -6,-82 -3,-83 -10,-66 -6,-68 -14,-50 -9,-51 -18,-33 -12,-35 -22,-10 -3,-14 -3,1 3,1 3,-14 22,-10 14,-32 19,-31 9,-52 14,-50 7,-67 10,-65 3,-84 6,-82"/></g><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#a0b9be"/><stop offset=".5" stop-color="#eedcc1"/><stop offset="1" stop-color="#fae2ba"/></linearGradient><filter id="paper"><feTurbulence type="fractalNoise" baseFrequency=".52" numOctaves="3" stitchTiles="stitch"/></filter></defs><rect width="1600" height="1000" fill="url(#sky)"/><circle cx="564" cy="305" r="82" fill="#fff1ce"/>' +
    ridge(482, 88, 0.6, '#c2bdb0') +
    ridge(530, 91, 5.2, '#9ca8a5') +
    ridge(622, 133, 6.15, '#708c89', 12) +
    ridge(700, 138, 4.8, '#496c68', 32) +
    ridge(830, 144, 0.45, '#2c5351', 60) +
    ridge(960, 148, 4, '#1a393c', 130) +
    '<rect width="1600" height="1000" filter="url(#paper)" opacity=".11"/></svg>'
  )
}
const wallpaper = landscape()
