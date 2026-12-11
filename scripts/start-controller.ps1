[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
$cli = Join-Path $PSScriptRoot '..\tools\dsh-mcp\controller-cli.mjs'
& $node $cli start
exit $LASTEXITCODE
