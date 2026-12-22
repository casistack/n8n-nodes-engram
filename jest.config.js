/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
	preset: 'ts-jest',
	testEnvironment: 'node',
	// Cache the sandbox's own built-ins during repeated graph validation.
	sandboxInjectedGlobals: ['Object', 'JSON', 'Math', 'Array', 'Number', 'String', 'Map', 'Set', 'Promise', 'isNaN', 'Symbol', 'Error'],
	roots: ['<rootDir>/tests'],
	testMatch: ['**/*.test.ts'],
	moduleFileExtensions: ['ts', 'js', 'json'],
	transform: {
		'^.+\\.ts$': ['ts-jest', {
			tsconfig: 'tsconfig.test.json',
		}],
	},
};
