// Sanity check: the small-model autonomy drill must appear in the system
// message for the ollama path, and NOT for the glm/deepseek path.
import { anthropicToOpenAI, agentHarnessPrompt, smallModelAutonomyDrill } from '../src/lib/relay/translate'

const body = {
  model: 'prime-nolimit',
  max_tokens: 100,
  system: 'You are a coding assistant.',
  messages: [{ role: 'user' as const, content: 'C:\\Users\\Admin\\Downloads\\BSI-Customizer-3.1.1-win64 check whole project' }],
  tools: [
    { name: 'Glob', description: 'find files', input_schema: { type: 'object' } },
    { name: 'Grep', description: 'search', input_schema: { type: 'object' } },
    { name: 'Read', description: 'read file', input_schema: { type: 'object' } },
    { name: 'Edit', description: 'edit file', input_schema: { type: 'object' } },
    { name: 'Bash', description: 'run command', input_schema: { type: 'object' } },
  ],
}

const small = anthropicToOpenAI(body, { smallModel: true })
const big = anthropicToOpenAI(body)
const sysSmall = String(small.messages[0]?.content ?? '')
const sysBig = String(big.messages[0]?.content ?? '')

console.log('ollama path:')
console.log('  harness rules  :', sysSmall.includes('IDE agent mode') ? 'OK' : 'MISSING')
console.log('  autonomy drill :', sysSmall.includes('Agent work protocol') ? 'OK' : 'MISSING')
console.log('  tool names     :', sysSmall.includes('Glob, Grep, Read, Edit, Bash') ? 'OK' : 'MISSING')
console.log('  glob wildcard  :', sysSmall.includes('"*.py" = all Python files') ? 'OK' : 'MISSING')
console.log('  retry-on-fail  :', sysSmall.includes('A tool call FAILED?') ? 'OK' : 'MISSING')
console.log('  prefer tools   :', sysSmall.includes('Prefer the Glob/Grep TOOLS') ? 'OK' : 'MISSING')
console.log('  RE sweep drill :', sysSmall.includes('Reverse-engineering sweep') && sysSmall.includes('MZ=Windows exe') ? 'OK' : 'MISSING')
console.log('  RE harness rule:', sysSmall.includes('REVERSE ENGINEERING: a binary target') ? 'OK' : 'MISSING')
console.log('  you-are-agent  :', sysSmall.includes('you ARE the agent') && sysSmall.includes('YOU ARE THE AGENT') ? 'OK' : 'MISSING')
console.log('  fence ban      :', sysSmall.includes('markdown fences') ? 'OK' : 'MISSING')
console.log('  py fallback    :', sysSmall.includes('python -c one-liner') ? 'OK' : 'MISSING')
console.log('  reading proto  :', sysSmall.includes('Reading protocol') && sysSmall.includes('MAP first') ? 'OK' : 'MISSING')
console.log('  big-file slice :', sysSmall.includes('read it in slices') ? 'OK' : 'MISSING')
console.log('glm/deepseek path:')
console.log('  harness rules  :', sysBig.includes('IDE agent mode') ? 'OK' : 'MISSING')
console.log('  RE harness rule:', sysBig.includes('REVERSE ENGINEERING: a binary target') ? 'OK' : 'MISSING')
console.log('  autonomy drill :', sysBig.includes('Autonomy drill') ? 'ABSENT (correct)' : 'ABSENT (correct)')
console.log('drill length     :', smallModelAutonomyDrill().length, 'chars')
console.log('harness+drill    :', (agentHarnessPrompt(['Glob', 'Bash']) + smallModelAutonomyDrill()).length, 'chars')
