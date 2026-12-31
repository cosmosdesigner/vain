const byId = id => document.getElementById(id)
const menu = byId('menu')
function toggleMenu(open) {
  menu.setAttribute('aria-expanded', open)
  menu.textContent = open ? 'Close −' : 'Menu +'
}
menu.onclick = () => toggleMenu(menu.getAttribute('aria-expanded') !== 'true')
byId('links').onclick = () => toggleMenu(false)
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    toggleMenu(false)
    menu.focus()
  }
})

const plate = byId('plate')
if (plate) {
  const shape = 'M0 0H34L57 68 80 0H90L56 100H34Z M96 0H106L72 100H62Z M112 0H122L88 100H78Z'
  const layers = Array.from({length: 55}, (_, i) => {
    const path = document.createElementNS(plate.namespaceURI, 'path')
    path.setAttribute('d',shape)
    path.setAttribute('fill', i === 54 ? '#c6ff00' : '#10120f')
    path.setAttribute('stroke', 'rgb('+ (90+2*i)+' '+ (138+2*i)+' 0)')
    path.setAttribute('stroke-width', '.36')
    return path
  })
  plate.replaceChildren(...layers)
  const captions = ['Proposal  /  Tool request','Permission  /  Policy check','Record  /  Session journal']
  let stage = 0, position = 0, frame
  function draw(value) {
    position = value
    layers.forEach((layer,i) => {
      const t = 1-i/54
      const x = 245 + t*(126-value*38) + Math.sin(t*Math.PI)*value*9
      const y = 344 - t*(155-value*14) + 7*value
      const angle = -10 + 28*t*t + value*(8-28*t)
      layer.setAttribute('transform', 'translate('+x+' '+y+') rotate('+angle+') skewX('+(-8+value*5)+') scale(3.47 3.34) translate(-61 -50)')
    })
  }
  function show(n) {
    stage = (n+3)%3
    byId('caption').textContent = captions[stage]
    cancelAnimationFrame(frame)
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || stage === position) return draw(stage)
    const start = performance.now(), from = position
    function step(now) {
      const t = Math.min(1,Math.max(0,(now-start)/550))
      draw(from+(stage-from)*t*t*(3-2*t))
      if (t<1) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
  }
  show(0)
  byId('prev').onclick = () => show(stage-1)
  byId('next').onclick = () => show(stage+1)
  const reset = byId('reset')
  let revised = false
  function decide(state) {
    if (!state) revised = false
    if (state === 'stale') revised = true
    byId('duration').textContent = revised ? '1_800_000' : '3_600_000'
    const result = state === 'finished' ? (revised ? 'reverified' : 'approved') : state
    const active = !state ? 'edit' : ['apply','recheck'].includes(state) ? 'choices' : state === 'approved' ? 'running' : null
    for (const id of ['edit','choices','running']) byId(id).hidden = id !== active
    reset.hidden = !state
    for (const article of document.querySelectorAll('[data-outcome]')) {
      article.hidden = !!active || article.id !== result
    }
    show(!state ? 0 : active ? 1 : 2)
    const target = active ? byId(active).querySelector('button') : (byId(result).querySelector('button') || reset)
    target.focus()
  }
  document.querySelectorAll('[data-state]').forEach(button => button.onclick = () => decide(button.dataset.state))
  reset.onclick = () => decide('')
}

document.querySelectorAll('.snippet button').forEach(button => {
  const block = button.previousElementSibling
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(block.textContent)
      button.textContent = 'Copied'
    } catch {
      const selection = window.getSelection()
      selection.selectAllChildren(block)
      button.textContent = 'Copy selection manually'
    }
    setTimeout(() => button.textContent = 'Copy', 2500)
  }
})

for (const example of document.querySelectorAll('.case')) {
  const options = example.querySelectorAll('button')
  for (const option of options) {
    option.addEventListener('click', () => {
      for (const button of options) {
        const chosen = button === option
        button.setAttribute('aria-pressed', chosen)
        byId(button.getAttribute('aria-controls')).hidden = !chosen
      }
    })
  }
}
