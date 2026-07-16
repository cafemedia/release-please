import { Commit } from '../commit';
import { RepositoryConfig } from '../manifest';
import { ManifestPlugin } from '../plugin';
import { Release } from '../release';
import { Scm } from '../scm';
import { Strategy } from '../strategy';
import { Logger } from '../util/logger';
/**
 * Propagates commits in uv workspace packages to configured, transitive
 * consumers before release pull requests are built.
 *
 * Unlike versioned package workspace plugins, a uv workspace can contain
 * internal packages that are not themselves release-please components. This
 * plugin therefore operates on raw commits rather than candidate pull
 * requests. The configured consumers keep their own release strategies and
 * versions.
 */
export declare class UvWorkspace extends ManifestPlugin {
    constructor(github: Scm, targetBranch: string, repositoryConfig: RepositoryConfig, logger?: Logger);
    preconfigure(strategiesByPath: Record<string, Strategy>, commitsByPath: Record<string, Commit[]>, releasesByPath: Record<string, Release>, commits?: Commit[]): Promise<Record<string, Strategy>>;
    private buildAllPackages;
    private resolveWorkspacePaths;
    private buildGraph;
    private fanOutCommits;
    private configurationError;
}
