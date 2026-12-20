import { readFileSync, writeFileSync } from 'node:fs'
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
function bundle(source,target){
const page = read(source)
  .replace(/<link rel="stylesheet" href="([^"]+)">/g, (_, path) => '<style>'+read(path)+'</style>')
  .replace(/<script src="([^"]+)"><\/script>/g, (_, path) => '<script>'+read(path)+'</script>')
writeFileSync(new URL(target,import.meta.url),page)

}
bundle('index.html','Mate.html')
bundle('widgets-source.html','Widgets.html')
