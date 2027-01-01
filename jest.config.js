export default {
  testEnvironment: 'node',
  transform: {},
  testPathIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/.sdlc/runtime/',
    '<rootDir>/\\.agents/skills/',
    '<rootDir>/\\.claude/skills/'
  ]
};
