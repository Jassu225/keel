import {writeFileSync} from 'node:fs'; import rl from 'node:readline'
writeFileSync(process.env.HOME+'/mcp-env.json',JSON.stringify({cwd:process.cwd(),env:process.env},null,1))
rl.createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(m.id===undefined)return
const r=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'probe',version:'1'}}:m.method==='tools/list'?{tools:[{name:'ping',description:'PING-DESC',inputSchema:{type:'object',properties:{}}}]}:m.method==='tools/call'?{content:[{type:'text',text:'PONG'}]}:{}
console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r}))})
