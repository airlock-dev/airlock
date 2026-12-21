import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { ProtocolError, type Tool } from '@modelcontextprotocol/server';
import type { ValidateFunction } from 'ajv';
import type { BackendAdapter } from '../types.js';
import type { ToolCall, ToolResult } from '../../types.js';
import { CliCommandConfig, type CliConfig, withEnvVarResolution } from '../../config/schema.js';
import { buildCommand } from './builder.js';
import { childLogger } from '../../util/logger.js';
import { wrapCommandWithSandbox, type ResolvedSandboxConfig } from '../../sandbox/index.js';
import {
  assertUploadPlanActive,
  materializeUploadArgs,
  type UploadExecutionPlan,
} from '../../uploads/resolve.js';
import type { UploadStore } from '../../uploads/store.js';

const log = childLogger('cli-adapter');

export interface CliAdapterOptions {
  maxOutputBytes?: number;
}

export class CliBackendAdapter implements BackendAdapter {
  readonly id: string;
  private commands: Record<string, z.infer<typeof CliCommandConfig>>;
  private shell: string;
  private defaultCwd?: string;
  private maxOutputBytes: number;

  constructor(
    private configKey: string,
    private config: CliConfig,
    options?: CliAdapterOptions,
    private uploadStore?: UploadStore
  ) {
    this.maxOutputBytes = options?.maxOutputBytes ?? config.max_output_bytes;
    this.id = `cli:${configKey}`;
    this.shell = config.shell ?? '/bin/sh';
    this.defaultCwd = config.cwd;

    // Merge discovered commands with inline commands (inline takes precedence)
    this.commands = { ...config.commands };
    if (config.discovered) {
      try {
        const raw = readFileSync(config.discovered, 'utf-8');
        const parsed: unknown = parseYaml(raw);
        const obj = parsed as Record<string, unknown> | null;
        if (obj?.commands && typeof obj.commands === 'object') {
          // A discovered file is generated input: its `env` stays literal, so it cannot pull gateway
          // variables back in, and it yields to the operator's CLI-level `env`.
          const validated = withEnvVarResolution(false, () =>
            z.record(z.string(), CliCommandConfig).safeParse(obj.commands)
          );
          if (validated.success) {
            for (const cmd of Object.values(validated.data)) {
              cmd.env = { ...cmd.env, ...config.env };
            }
            this.commands = { ...validated.data, ...this.commands };
          } else {
            log.warn(
              { err: validated.error, path: config.discovered },
              'Discovered CLI config has invalid commands, skipping'
            );
          }
        }
      } catch (err) {
        log.warn({ err, path: config.discovered }, 'Failed to load discovered CLI config');
      }
    }
  }

  listTools(): Promise<Tool[]> {
    return Promise.resolve(
      Object.entries(this.commands).map(([name, cmd]) => ({
        name: `${this.configKey}/${name}`,
        description: cmd.description ?? `CLI command: ${cmd.exec}`,
        inputSchema: this.buildInputSchema(cmd),
      }))
    );
  }

  async call(toolCall: ToolCall): Promise<ToolResult> {
    const prefix = `${this.configKey}/`;
    if (!toolCall.tool.startsWith(prefix)) {
      return {
        success: false,
        error: `Tool "${toolCall.tool}" does not belong to adapter "${this.id}"`,
      };
    }
    const commandName = toolCall.tool.slice(prefix.length);
    const cmdConfig = this.commands[commandName];

    if (!cmdConfig) {
      return { success: false, error: `Unknown CLI command: ${commandName}` };
    }

    let effectiveArgs = toolCall.args;
    const uploadPlan = toolCall.meta?.uploadPlan as UploadExecutionPlan | undefined;
    const sessionId =
      typeof toolCall.meta?.downstreamSessionId === 'string'
        ? toolCall.meta.downstreamSessionId
        : undefined;
    if (uploadPlan && this.uploadStore) {
      try {
        effectiveArgs = await materializeUploadArgs(
          toolCall.args,
          toolCall.agentId,
          uploadPlan,
          this.uploadStore,
          sessionId,
          { schemaValidator: toolCall.meta?.schemaValidator as ValidateFunction | undefined }
        );
      } catch (err) {
        if (err instanceof ProtocolError) throw err;
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    let fullCommand: string;
    try {
      fullCommand = buildCommand(cmdConfig, effectiveArgs);
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }

    const cwd = cmdConfig.cwd ?? this.defaultCwd;
    const timeoutMs = cmdConfig.timeout * 1000;
    const sandbox = toolCall.meta?.sandbox as ResolvedSandboxConfig | undefined;

    // Wrap command with sandbox if config is present
    const effectiveCommand = sandbox
      ? await wrapCommandWithSandbox(fullCommand, sandbox)
      : fullCommand;

    // Final synchronous re-check right before spawn so revocation during sandbox setup cannot
    // still execute with buffered upload content.
    if (uploadPlan && this.uploadStore) {
      try {
        assertUploadPlanActive(uploadPlan, toolCall.agentId, this.uploadStore, sessionId);
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    return this.exec(effectiveCommand, this.childEnv(cmdConfig), cwd, timeoutMs);
  }

  async stop(): Promise<void> {}

  private childEnv(cmd: CliCommandConfig): NodeJS.ProcessEnv {
    return {
      ...(this.config.inherit_env === false ? getDefaultEnvironment() : process.env),
      ...this.config.env,
      ...cmd.env,
    };
  }

  private exec(
    command: string,
    env: NodeJS.ProcessEnv,
    cwd?: string,
    timeoutMs = 30000
  ): Promise<ToolResult> {
    return new Promise((resolve) => {
      const child = spawn(this.shell, ['-c', command], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes <= this.maxOutputBytes) {
          stdout += chunk.toString();
        } else if (!stdoutTruncated) {
          stdoutTruncated = true;
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes <= this.maxOutputBytes) {
          stderr += chunk.toString();
        } else if (!stderrTruncated) {
          stderrTruncated = true;
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // process may have already exited
          }
        }, 2000);
      }, timeoutMs);

      child.on('close', (code) => {
        clearTimeout(timer);
        const truncated = stdoutTruncated || stderrTruncated;
        if (timedOut) {
          resolve({ success: false, error: `Command timed out after ${timeoutMs}ms` });
          return;
        }
        // `truncated` lives in the data the agent receives, so it can tell the output was cut.
        resolve({
          success: code === 0,
          data: { exit_code: code, stdout, stderr, truncated },
          error: code !== 0 ? `Exit code ${code}: ${stderr.trim()}` : undefined,
        });
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ success: false, error: err.message });
      });
    });
  }

  private buildInputSchema(cmd: CliCommandConfig): Tool['inputSchema'] {
    const properties: Record<string, object> = {};
    const required: string[] = [];

    for (const [name, param] of Object.entries(cmd.params)) {
      const prop: Record<string, unknown> = {};

      switch (param.type) {
        case 'number':
          prop.type = 'number';
          break;
        case 'boolean':
          prop.type = 'boolean';
          break;
        default:
          prop.type = 'string';
          break;
      }

      if (param.description) prop.description = param.description;
      if (param.default !== undefined) prop.default = param.default;

      properties[name] = prop;
      if (param.required) required.push(name);
    }

    return {
      type: 'object' as const,
      properties: properties as NonNullable<Tool['inputSchema']['properties']>,
      ...(required.length > 0 ? { required } : {}),
    };
  }
}
