const journeys = {
  build: [
    ['author vain','What am I building?', 'You want Vain to turn a source file into a Markdown draft. As the author, you give the model a tool it can call.', 'vain-docs  /  vain_docs', 'The package is called vain-docs. The tool inside it is called vain_docs.'],
    ['cli worker guest','Where will it run?', 'You prepare the package in Node.js. Later, when someone uses it, Vain starts a separate worker. Inside it, QuickJS runs your JavaScript.', 'entry.js → QuickJS', 'The script must ask Vain for files. It has no direct access to Node’s file system.'],
    ['manager package','How does Vain recognise it?', 'You describe the tool in a manifest, a file listing its name, inputs and requested access. Vain’s package checker reads this description.', 'path   required string\ntitle  optional string', 'For this tool, the user supplies a file path. A title is optional.'],
    ['bundle manifest base','What do I ship?', 'Pass the manifest and the script source to the SDK’s bundle function. It calculates a fingerprint for the code and builds the archive.', 'const { archive, sha256 } =\n  bundle(manifest, source)', 'You can share the archive. Its fingerprint helps identify the exact package a user reviews.']
  ],
  install: [
    ['operator vain','How do I add it?', 'Use a workspace linked to a personal or work profile. Open the add-on catalogue and select Source documentation · Markdown.', '/addons → Browse bundled add-ons', 'The default local mode has no add-ons. The bundled catalogue needs no download.'],
    ['cli lock','Where is my choice saved?', 'Review the package and its permissions. Vain saves the installed version and your decisions in a small SQLite database for that profile.', 'personal ≠ work', 'Installing it for personal projects does not enable it for work.'],
    ['terminal manager package lock','What am I allowing?', 'The package requests read access across the workspace. Review that scope before granting it. You can install with access withheld and grant it later.', 'read  ·  .  (workspace)', 'Each request still has to satisfy the workspace rules. You can revoke access in /addons.'],
    ['verify parse lock','What if the code changes?', 'Vain checks that the package matches its recorded fingerprint. It checks the stored package again before use.', 'verifiedPackage() → manifestOf()', 'A mismatch stops the load. A matching fingerprint alone grants no permission.']
  ],
  use: [
    ['operator vain local','Can I get a draft?', 'In a profile with vain-docs enabled, ask a local model to document a file. In this example the model proposes the vain_docs tool.', '“Document src/router.ts”', 'Vain coordinates the request. The model proposes the tool, and the host checks access.'],
    ['cli lock worker guest files','Who opens my file?', 'Vain checks the installed version and starts a worker. The script asks the host, the part of Vain that controls file access, to read the source.', 'host.read("src/router.ts")', 'Only the host can supply the file contents to the script.'],
    ['manager lock files runner','Can the read go ahead?', 'The Addons component checks the current grant and asks the workspace to enforce its rules. In this example both allow the read.', 'read → allowed', 'The worker receives the source and prepares Markdown from declarations and comments.'],
    ['invoke run worker guest','What comes back?', 'The worker calls the script’s invoke function. Vain checks its result and passes it back into the conversation.', 'vainAddon.invoke(name, input, host)', 'You get a Markdown draft to review. The add-on does not save or publish it.']
  ]
}
const deniedViews = [
  ['manager lock files','What if I withhold the grant?', 'The host checks the read request and finds no permission for this profile.', 'read → denied', 'The worker receives no source. The file stays unchanged.'],
  ['invoke run worker guest','What does the tool return?', 'The script cannot build a draft from a file it could not read. The host reports the failed operation to the conversation.', 'No Markdown generated', 'Review the scope in /addons. If you choose to grant it, ask again.']
]
const routes = Object.keys(journeys)
const levels = [...document.querySelectorAll('[name=c4-level]')]
let route = 'build', level = 0, denied = false
function renderJourney() {
  const branch = route === 'use' && level >= 2
  const [nodes, question, answer, example, takeaway] = branch && denied ?
    deniedViews[level-2] : journeys[route][level]
  document.querySelectorAll('[data-route]').forEach(button => {
    button.setAttribute('aria-pressed', button.dataset.route === route)
  })
  levels[level].checked = true
  const panel = byId('c4-c'+(level+1))
  const selected = nodes.split(' ')
  panel.querySelectorAll('[data-node]').forEach(rect => {
    rect.classList.toggle('focus-node', selected.includes(rect.dataset.node))
  })
  const canvas = panel.querySelector('.c4-canvas')
  const box = panel.querySelector('.focus-node').getBoundingClientRect()
  canvas.scrollLeft += box.left + box.width/2 - canvas.getBoundingClientRect().left - canvas.clientWidth/2
  byId('role').textContent = (route === 'build' ? 'Add-on author' : 'Developer') + '  /  '+ (level+1) +' of 4'
  for (const [id,label] of Object.entries({question,answer,example,takeaway})) byId(id).textContent = label
  byId('back').disabled = route === 'build' && !level
  byId('advance').textContent = level < 3 ? 'Next view →' : {build:'Install it →',install:'Generate docs →',use:'Start over ↺'}[route]
  byId('access').hidden = !branch
  byId('access').textContent = denied ? 'Show allowed read' : 'What if I deny access?'
  byId('access').setAttribute('aria-pressed', denied)
}
function navigate(nextRoute, nextLevel) {
  if (route !== nextRoute || nextLevel < 2) denied = false
  route = nextRoute
  level = nextLevel
  history.replaceState(null, '', '#'+route+'-'+(level+1))
  renderJourney()
}
document.querySelectorAll('[data-route]').forEach(button => button.onclick = () => navigate(button.dataset.route,0))
levels.forEach((radio,i) => radio.onchange = () => navigate(route,i))
function move(delta) {
  const index = (routes.indexOf(route)*4+level+delta+12)%12
  navigate(routes[Math.floor(index/4)],index%4)
  if (byId('question').getBoundingClientRect().top < 0) byId('sdk-map').scrollIntoView()
}
byId('back').onclick = () => move(-1)
byId('advance').onclick = () => move(1)
byId('access').onclick = () => { denied = !denied; renderJourney() }
function restore() {
  const match = location.hash.match(/^#(build|install|use)(?:-([1-4]))?$/)
  if (match) {
    route = match[1]
    level = Number(match[2] || 1)-1
    denied = false
    byId('sdk-map').scrollIntoView()
  }
  const target = byId(location.hash.slice(1))
  if (target && byId('technical').contains(target)) {
    byId('technical').open = true
    target.scrollIntoView()
  }
  renderJourney()
}
window.addEventListener('hashchange',restore)
restore()
