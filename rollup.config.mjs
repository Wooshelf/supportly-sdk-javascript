import typescript from 'rollup-plugin-typescript2';

export default {
  input: 'src/index.ts',
  output: [
    {
      file: 'dist/supportly.cjs.js',
      format: 'cjs',
      sourcemap: true,
    },
    {
      file: 'dist/supportly.esm.js',
      format: 'es',
      sourcemap: true,
    },
    {
      file: 'dist/supportly.umd.js',
      format: 'umd',
      name: 'Supportly',
      sourcemap: true,
    },
  ],
  plugins: [
    typescript({
      tsconfig: './tsconfig.json',
    }),
  ],
};
