/**
 * The branches a merge counts into besides the repository's default one. A merge into any other
 * branch (a stack parent) has not reached the project yet.
 */
export const INTEGRATION_BRANCHES: readonly string[] = ['main', 'master', 'develop']

/** `known`: the branch the repository itself names as its default or its rules name as the base. */
export const isIntegrationBranch = (name: string, known?: string | null): boolean => name === known || INTEGRATION_BRANCHES.includes(name)
