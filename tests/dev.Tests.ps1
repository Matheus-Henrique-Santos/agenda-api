# Testes do dev.ps1 (Pester 5). Carrega só a função Invoke-Sondagem pelo AST,
# sem executar o script (que subiria a stack).
BeforeAll {
    $erros = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $PSScriptRoot '..' 'dev.ps1'), [ref]$null, [ref]$erros)
    $funcao = $ast.Find({
            param($no)
            $no -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $no.Name -eq 'Invoke-Sondagem'
        }, $true)
    . ([scriptblock]::Create($funcao.Extent.Text))
}

Describe 'Invoke-Sondagem' {
    BeforeEach { $ErrorActionPreference = 'Stop' }

    It 'comando inexistente devolve Ok falso, sem exceção' {
        { $script:r = Invoke-Sondagem { comando-que-nao-existe-xyz --versao } } | Should -Not -Throw
        $script:r.Ok | Should -BeFalse
    }

    It 'comando nativo que escreve no stderr e sai com erro devolve Ok falso, sem exceção' {
        { $script:r = Invoke-Sondagem { sh -c 'echo falhou >&2; exit 3' } } | Should -Not -Throw
        $script:r.Ok | Should -BeFalse
    }

    It 'comando nativo com sucesso devolve Ok verdadeiro e a saída' {
        $r = Invoke-Sondagem { sh -c 'echo aviso >&2; echo pronto' }
        $r.Ok | Should -BeTrue
        $r.Saida | Should -Be 'pronto'
    }
}
