$p = 'backend\server\routes\invoices.js'
$t = Get-Content $p -Raw
$start = $t.IndexOf('// Traditional hosting-company invoice layout')
$marker = $t.LastIndexOf('// ---', $start)
$end = $t.IndexOf('export { router as invoicesRouter };')
Write-Output "start=$start marker=$marker end=$end total=$($t.Length)"
$head = $t.Substring(0, $marker)
Set-Content -Path $p -Value ($head + '@@NEWCODE@@' + $t.Substring($end)) -NoNewline -Encoding UTF8
