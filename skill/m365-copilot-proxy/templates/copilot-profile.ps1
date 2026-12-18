# Copilot CLI wrapper for the PowerShell profile ($PROFILE).
# Enterprise-managed model policy only yields to an explicit --model flag in
# interactive mode, so new sessions get --model $env:COPILOT_MODEL and
# --reasoning-effort high unless already passed. --resume, subcommands and
# --version/--help are left untouched.
function copilot {
    $copilotExecutable = (Get-Command copilot.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $copilotArguments = @($args)
    $hasContinuationLimit = $false
    $hasModel = $false
    $hasReasoningEffort = $false
    $hasResume = $false
    $isInfoFlag = $false
    $firstPositional = $null
    $valueTakingFlags = @(
        '-p', '--prompt', '-i', '--interactive', '-C', '--model', '--reasoning-effort', '--effort',
        '--config-dir', '--log-dir', '--log-level', '--resume', '--agent', '--mode', '--context',
        '--auto-tier', '--fusion-tier', '--output-format', '--add-dir', '--additional-mcp-config',
        '--stream', '--share', '--max-autopilot-continues', '--max-ai-credits', '--session-id', '--connect'
    )
    $subcommands = @(
        'config', 'help', 'update', 'login', 'logout', 'init', 'instruction', 'mcp',
        'skill', 'plugin', 'sandbox', 'sessions', 'memories', 'lsp', 'workflow'
    )
    for ($idx = 0; $idx -lt $copilotArguments.Count; $idx++) {
        $argument = [string]$copilotArguments[$idx]
        if ($argument -eq '--') { break }
        if ($argument -cmatch '^--max-autopilot-continues(?:=|$)') { $hasContinuationLimit = $true }
        if ($argument -cmatch '^--model(?:=|$)') { $hasModel = $true }
        if ($argument -cmatch '^--(?:reasoning-)?effort(?:=|$)') { $hasReasoningEffort = $true }
        if ($argument -cmatch '^--resume(?:=|$)') { $hasResume = $true }
        if ($argument -ceq '--version' -or $argument -ceq '-v' -or $argument -ceq '--help' -or $argument -ceq '-h') { $isInfoFlag = $true }
        if ($argument.StartsWith('-')) {
            if (-not $argument.Contains('=') -and ($valueTakingFlags -ccontains $argument)) { $idx++ }
            continue
        }
        if ($null -eq $firstPositional) { $firstPositional = $argument }
    }
    $isSubcommand = ($null -ne $firstPositional) -and ($subcommands -ccontains $firstPositional)
    $prefix = @()
    if (-not $hasContinuationLimit) {
        $prefix += @('--max-autopilot-continues', '20')
    }
    if (-not $hasModel -and -not $hasResume -and -not $isInfoFlag -and -not $isSubcommand) {
        $defaultModel = $env:COPILOT_MODEL
        if ([string]::IsNullOrWhiteSpace($defaultModel)) {
            $defaultModel = [Environment]::GetEnvironmentVariable('COPILOT_MODEL', 'User')
        }
        if (-not [string]::IsNullOrWhiteSpace($defaultModel)) {
            $prefix += @('--model', $defaultModel)
        }
    }
    if (-not $hasReasoningEffort -and -not $hasResume -and -not $isInfoFlag -and -not $isSubcommand) {
        $prefix += @('--reasoning-effort', 'high')
    }
    if ($prefix.Count -gt 0) {
        $copilotArguments = $prefix + $copilotArguments
    }
    if ($MyInvocation.ExpectingInput) {
        $input | & $copilotExecutable @copilotArguments
    }
    else {
        & $copilotExecutable @copilotArguments
    }
}
