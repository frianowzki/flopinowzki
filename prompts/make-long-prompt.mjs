#!/usr/bin/env node
// Regenerates the long prompt used by the `offer-long-14b` preset.
// 464-char paragraph x 464 lines = 215,759 chars = 40,367 Qwen tokens (fits 40,960 context with 256 output).
// Usage: node prompts/make-long-prompt.mjs [lines] > prompt-long.txt
const PARA = "The history of computing begins with the abacus and the mechanical calculators of the seventeenth century. Charles Babbage designed the Analytical Engine; Ada Lovelace wrote the first algorithm. In the twentieth century, Turing, Shannon and von Neumann laid the foundations, and the stored-program computer, the transistor, the integrated circuit and the microprocessor turned computation into an industry. Today networks, GPUs and large language models extendxxxx"
const lines = Number(process.argv[2] || 464)
if (!Number.isInteger(lines) || lines < 1) throw new Error('lines must be a positive integer')
process.stdout.write(Array.from({ length: lines }, () => PARA).join('\n'))
