/** esbuild's text loader turns the stylesheet into a string inside the client bundle (scripts/build.mjs). */
declare module '*.css' {
  const text: string
  export default text
}
