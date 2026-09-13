import type { Config } from 'jest';

const config: Config = {
  testEnvironment: 'node',
  roots: ['<rootDir>', '<rootDir>/test'],
  testMatch: ['**/*.test.ts', '**/*.test.js'],
  transform: {
    '^.+\\.tsx?$': 'ts-jest',
  },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  // --- fork-local addition ---
  // test/integration/cfn-equivalence.test.ts は test/snapshots/baseline/ に置かれた
  // 事前生成テンプレートを読むが、この成果物は上流にコミットされておらず上流でも失敗する。
  // ファイル自体は上流との modify/delete 衝突を避けるため削除せず残し、実行だけ除外する。
  testPathIgnorePatterns: ['/node_modules/', '/cdk.out/', '/test/integration/'],
  collectCoverageFrom: [
    'lib/**/*.ts',
    'custom-resources/**/*.js',
    '!lib/**/*.d.ts',
  ],
};

export default config;
