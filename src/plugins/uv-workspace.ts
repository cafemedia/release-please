// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import * as TOML from '@iarna/toml';
import {posix as path} from 'path';
import {Commit} from '../commit';
import {ConfigurationError} from '../errors';
import {ROOT_PROJECT_PATH, RepositoryConfig} from '../manifest';
import {ManifestPlugin} from '../plugin';
import {Release} from '../release';
import {Scm} from '../scm';
import {Strategy} from '../strategy';
import {logger as defaultLogger, Logger} from '../util/logger';
import {DependencyGraph, DependencyNode, addPath} from './workspace';

interface UvSource {
  workspace?: boolean;
}

interface UvProject {
  name?: string;
  dependencies?: unknown;
  'optional-dependencies'?: Record<string, unknown>;
}

interface UvPyProject {
  project?: UvProject;
  'dependency-groups'?: Record<string, unknown>;
  tool?: {
    uv?: {
      package?: boolean;
      'dev-dependencies'?: unknown;
      sources?: Record<string, unknown>;
      workspace?: {
        members?: unknown;
        exclude?: unknown;
      };
    };
  };
}

interface UvWorkspacePackage {
  path: string;
  normalizedName: string;
  isPackage: boolean;
  dependencyNames: Set<string>;
  workspaceSourceNames: Set<string>;
}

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
export class UvWorkspace extends ManifestPlugin {
  constructor(
    github: Scm,
    targetBranch: string,
    repositoryConfig: RepositoryConfig,
    logger: Logger = defaultLogger
  ) {
    super(github, targetBranch, repositoryConfig, logger);
  }

  async preconfigure(
    strategiesByPath: Record<string, Strategy>,
    commitsByPath: Record<string, Commit[]>,
    releasesByPath: Record<string, Release>,
    commits?: Commit[]
  ): Promise<Record<string, Strategy>> {
    this.logger.info('Running uv-workspace plugin');

    const workspacePackages = await this.buildAllPackages();
    if (workspacePackages.length === 0) {
      return strategiesByPath;
    }

    const allCommits = commits ?? collectCommits(commitsByPath);
    if (allCommits.length === 0) {
      return strategiesByPath;
    }

    const graph = this.buildGraph(workspacePackages);
    this.fanOutCommits(
      graph,
      workspacePackages,
      commitsByPath,
      releasesByPath,
      allCommits
    );
    return strategiesByPath;
  }

  private async buildAllPackages(): Promise<UvWorkspacePackage[]> {
    const rootContents = await this.github.getFileContentsOnBranch(
      'pyproject.toml',
      this.targetBranch
    );
    const rootPyProject = parsePyProject(rootContents.parsedContent);
    const workspace = rootPyProject.tool?.uv?.workspace;
    if (!workspace) {
      this.logger.warn(
        'uv-workspace plugin used, but top-level pyproject.toml does not define [tool.uv.workspace]'
      );
      return [];
    }

    const memberPatterns = stringArray(workspace.members);
    if (!memberPatterns) {
      this.logger.warn(
        'uv-workspace plugin used, but [tool.uv.workspace].members is not an array of strings'
      );
      return [];
    }
    const excludePatterns = stringArray(workspace.exclude) ?? [];

    const memberPaths = await this.resolveWorkspacePaths(memberPatterns);
    const excludedPaths = new Set(
      await this.resolveWorkspacePaths(excludePatterns)
    );
    const paths = Array.from(memberPaths)
      .filter(memberPath => !excludedPaths.has(memberPath))
      .sort();

    const packages: UvWorkspacePackage[] = [];
    if (rootPyProject.project?.name) {
      packages.push(buildPackage(ROOT_PROJECT_PATH, rootPyProject));
    }

    for (const memberPath of paths) {
      if (memberPath === ROOT_PROJECT_PATH) {
        continue;
      }
      const manifestPath = addPath(memberPath, 'pyproject.toml');
      const contents = await this.github.getFileContentsOnBranch(
        manifestPath,
        this.targetBranch
      );
      const pyProject = parsePyProject(contents.parsedContent);
      if (!pyProject.project?.name) {
        this.logger.warn(
          `workspace member at ${manifestPath} is missing [project.name]`
        );
        continue;
      }
      packages.push(buildPackage(memberPath, pyProject));
    }

    const packagesByName = new Map<string, UvWorkspacePackage>();
    for (const pkg of packages) {
      const duplicate = packagesByName.get(pkg.normalizedName);
      if (duplicate) {
        throw this.configurationError(
          `workspace members at ${duplicate.path} and ${pkg.path} have the same normalized project name: ${pkg.normalizedName}`
        );
      }
      packagesByName.set(pkg.normalizedName, pkg);
    }
    return packages;
  }

  private async resolveWorkspacePaths(
    patterns: string[]
  ): Promise<Set<string>> {
    const paths = new Set<string>();
    for (const pattern of patterns) {
      let normalizedPattern: string;
      try {
        normalizedPattern = normalizeWorkspacePath(pattern);
      } catch (error) {
        throw this.configurationError((error as Error).message);
      }
      if (!hasGlobMagic(normalizedPattern)) {
        paths.add(normalizedPattern);
        continue;
      }

      const manifests = await this.github.findFilesByGlobAndRef(
        addPath(normalizedPattern, 'pyproject.toml'),
        this.targetBranch
      );
      for (const manifest of manifests) {
        if (path.basename(manifest) === 'pyproject.toml') {
          paths.add(normalizeWorkspacePath(path.dirname(manifest)));
        }
      }
    }
    return paths;
  }

  private buildGraph(
    workspacePackages: UvWorkspacePackage[]
  ): DependencyGraph<UvWorkspacePackage> {
    const workspacePackageNames = new Set(
      workspacePackages
        .filter(pkg => pkg.isPackage)
        .map(pkg => pkg.normalizedName)
    );
    const graph = new Map<string, DependencyNode<UvWorkspacePackage>>();

    for (const pkg of workspacePackages) {
      const dependencies = Array.from(pkg.dependencyNames).filter(
        dependencyName =>
          pkg.workspaceSourceNames.has(dependencyName) &&
          workspacePackageNames.has(dependencyName)
      );
      graph.set(pkg.normalizedName, {
        deps: dependencies,
        value: pkg,
      });
    }
    return graph;
  }

  private fanOutCommits(
    graph: DependencyGraph<UvWorkspacePackage>,
    workspacePackages: UvWorkspacePackage[],
    commitsByPath: Record<string, Commit[]>,
    releasesByPath: Record<string, Release>,
    allCommits: Commit[]
  ) {
    const dependents = invertGraph(graph);
    const packagesByPath = [...workspacePackages].sort(
      (a, b) => pathDepth(b.path) - pathDepth(a.path)
    );
    const configuredPaths = new Set(Object.keys(this.repositoryConfig));
    const eligibleCommitShasByPath = new Map<string, Set<string>>();
    const additionsByPath = new Map<string, Commit[]>();

    for (const pkg of workspacePackages) {
      if (!configuredPaths.has(pkg.path)) {
        continue;
      }
      const releaseSha = releasesByPath[pkg.path]?.sha;
      eligibleCommitShasByPath.set(
        pkg.path,
        new Set(
          commitsAfterSha(allCommits, releaseSha).map(commit => commit.sha)
        )
      );
    }

    for (const commit of allCommits) {
      const changedPackages = packagesTouchedByCommit(commit, packagesByPath);
      if (changedPackages.size === 0) {
        continue;
      }

      const affectedPackages = new Set(changedPackages);
      for (const packageName of changedPackages) {
        for (const dependent of transitiveDependents(packageName, dependents)) {
          affectedPackages.add(dependent);
        }
      }

      for (const packageName of affectedPackages) {
        const pkg = graph.get(packageName)?.value;
        if (!pkg || !configuredPaths.has(pkg.path)) {
          continue;
        }
        if (!eligibleCommitShasByPath.get(pkg.path)?.has(commit.sha)) {
          continue;
        }
        const additions = additionsByPath.get(pkg.path) ?? [];
        additions.push(commit);
        additionsByPath.set(pkg.path, additions);
      }
    }

    for (const [configuredPath, additions] of additionsByPath) {
      const existing = commitsByPath[configuredPath] ?? [];
      const merged = mergeCommits(existing, additions, allCommits);
      const addedCount = merged.length - existing.length;
      if (addedCount > 0) {
        this.logger.info(
          `Added ${addedCount} workspace dependency commit(s) to ${configuredPath}`
        );
      }
      commitsByPath[configuredPath] = merged;
    }
  }

  private configurationError(message: string): ConfigurationError {
    return new ConfigurationError(
      message,
      'uv-workspace',
      `${this.github.repository.owner}/${this.github.repository.repo}`
    );
  }
}

function parsePyProject(content: string): UvPyProject {
  return TOML.parse(content) as UvPyProject;
}

function buildPackage(
  packagePath: string,
  pyProject: UvPyProject
): UvWorkspacePackage {
  const name = pyProject.project!.name!;
  const dependencyNames = new Set<string>();
  collectRequirements(pyProject.project?.dependencies, dependencyNames);
  for (const requirements of Object.values(
    pyProject.project?.['optional-dependencies'] ?? {}
  )) {
    collectRequirements(requirements, dependencyNames);
  }
  for (const requirements of Object.values(
    pyProject['dependency-groups'] ?? {}
  )) {
    collectRequirements(requirements, dependencyNames);
  }
  collectRequirements(
    pyProject.tool?.uv?.['dev-dependencies'],
    dependencyNames
  );

  const workspaceSourceNames = new Set<string>();
  for (const [sourceName, source] of Object.entries(
    pyProject.tool?.uv?.sources ?? {}
  )) {
    if (isWorkspaceSource(source)) {
      workspaceSourceNames.add(normalizeProjectName(sourceName));
    }
  }

  return {
    path: packagePath,
    normalizedName: normalizeProjectName(name),
    isPackage: pyProject.tool?.uv?.package !== false,
    dependencyNames,
    workspaceSourceNames,
  };
}

function collectRequirements(value: unknown, names: Set<string>) {
  if (!Array.isArray(value)) {
    return;
  }
  for (const requirement of value) {
    if (typeof requirement !== 'string') {
      continue;
    }
    const name = requirementName(requirement);
    if (name) {
      names.add(name);
    }
  }
}

function requirementName(requirement: string): string | undefined {
  const match = requirement.match(
    /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/
  );
  return match ? normalizeProjectName(match[1]) : undefined;
}

function normalizeProjectName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

function isWorkspaceSource(source: unknown): boolean {
  return Array.isArray(source)
    ? source.some(candidate => isWorkspaceSource(candidate))
    : isUvSource(source) && source.workspace === true;
}

function isUvSource(source: unknown): source is UvSource {
  return typeof source === 'object' && source !== null;
}

function stringArray(value: unknown): string[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    return undefined;
  }
  return value as string[];
}

function normalizeWorkspacePath(workspacePath: string): string {
  const normalized = path.normalize(
    workspacePath.replace(/\\/g, '/').replace(/^\.\//, '')
  );
  if (
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.isAbsolute(normalized)
  ) {
    throw new Error(
      `workspace path must be repository-relative: ${workspacePath}`
    );
  }
  return normalized === '' ? ROOT_PROJECT_PATH : normalized;
}

function hasGlobMagic(workspacePath: string): boolean {
  return /[*?[\]{}!]/.test(workspacePath);
}

function invertGraph(
  graph: DependencyGraph<UvWorkspacePackage>
): Map<string, Set<string>> {
  const dependents = new Map<string, Set<string>>();
  for (const packageName of graph.keys()) {
    dependents.set(packageName, new Set());
  }
  for (const [packageName, node] of graph) {
    for (const dependency of node.deps) {
      dependents.get(dependency)?.add(packageName);
    }
  }
  return dependents;
}

function transitiveDependents(
  packageName: string,
  dependents: Map<string, Set<string>>
): Set<string> {
  const visited = new Set<string>();
  const pending = [...(dependents.get(packageName) ?? [])];
  while (pending.length > 0) {
    const dependent = pending.pop()!;
    if (visited.has(dependent)) {
      continue;
    }
    visited.add(dependent);
    pending.push(...(dependents.get(dependent) ?? []));
  }
  return visited;
}

function packagesTouchedByCommit(
  commit: Commit,
  packagesByPath: UvWorkspacePackage[]
): Set<string> {
  const touched = new Set<string>();
  for (const file of commit.files ?? []) {
    const normalizedFile = file.replace(/\\/g, '/').replace(/^\.\//, '');
    const pkg = packagesByPath.find(candidate =>
      candidate.path === ROOT_PROJECT_PATH
        ? true
        : normalizedFile === candidate.path ||
          normalizedFile.startsWith(`${candidate.path}/`)
    );
    if (pkg) {
      touched.add(pkg.normalizedName);
    }
  }
  return touched;
}

function pathDepth(packagePath: string): number {
  return packagePath === ROOT_PROJECT_PATH ? -1 : packagePath.split('/').length;
}

function commitsAfterSha(commits: Commit[], sha?: string): Commit[] {
  if (!sha) {
    return commits;
  }
  const index = commits.findIndex(commit => commit.sha === sha);
  return index === -1 ? commits : commits.slice(0, index);
}

function collectCommits(commitsByPath: Record<string, Commit[]>): Commit[] {
  const commits: Commit[] = [];
  const seen = new Set<string>();
  for (const pathCommits of Object.values(commitsByPath)) {
    for (const commit of pathCommits) {
      if (!seen.has(commit.sha)) {
        seen.add(commit.sha);
        commits.push(commit);
      }
    }
  }
  return commits;
}

function mergeCommits(
  existing: Commit[],
  additions: Commit[],
  allCommits: Commit[]
): Commit[] {
  const commitsBySha = new Map<string, Commit>();
  for (const commit of [...existing, ...additions]) {
    commitsBySha.set(commit.sha, commit);
  }

  const merged: Commit[] = [];
  for (const commit of allCommits) {
    const selected = commitsBySha.get(commit.sha);
    if (selected) {
      merged.push(selected);
      commitsBySha.delete(commit.sha);
    }
  }
  merged.push(...commitsBySha.values());
  return merged;
}
