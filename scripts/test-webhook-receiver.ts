/** Minimal webhook receiver for manual OTP testing: logs codes to .tools/otp.log */
const port = Number(process.env.PORT || 9991)
Bun.serve({
  port,
  fetch: async (req) => {
    if (req.method === 'POST') {
      try {
        const body = (await req.json()) as { code?: string; message?: string }
        if (body.code) {
          await Bun.write(
            new URL('../.tools/otp.log', import.meta.url).pathname,
            `${new Date().toISOString()} code=${body.code}\n`,
            { append: true }
          )
        }
      } catch {}
      return Response.json({ ok: true })
    }
    return Response.json({ ok: true, hint: 'POST login codes here' })
  },
})
console.log(`webhook receiver listening on http://localhost:${port}/hook`)
