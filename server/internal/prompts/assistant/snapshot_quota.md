{{- if .Accounts -}}
{{range $i, $a := .Accounts}}{{if $i}} | {{end}}{{ctx $a.Name}}{{with $a.Where}}[{{range $j, $w := .}}{{if $j}}、{{end}}{{ctx $w}}{{end}}]{{end}}{{if $a.Stale}}（数据陈旧，是 {{$a.SampledAt.Format "01-02 15:04"}} 的数）{{end}}{{if $a.Failed}}（最近一次没读到，是上次的数）{{end}}{{range $j, $w := $a.Windows}}{{if $j}}；{{else}} {{end}}{{with $w.Model}}{{ctx .}} {{end}}{{$w.Label}}{{if ge $w.Used 100}}已用完{{else}}用{{$w.Used}}%{{end}}{{if not $w.Resets.IsZero}} {{$w.Resets.Format "01-02 15:04"}}刷新(剩{{if $w.Days}}{{$w.Days}}d{{else if $w.Hours}}{{$w.Hours}}h{{else}}不到1h{{end}}){{end}}{{end}}{{end}}{{with .More}} | 另有 {{.}} 个账号{{end}}
{{- else -}}
没有电脑或网关上报额度数据（不知道剩多少，不等于没用）
{{- end}}
