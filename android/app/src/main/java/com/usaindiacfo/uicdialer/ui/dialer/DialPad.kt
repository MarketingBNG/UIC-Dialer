package com.usaindiacfo.uicdialer.ui.dialer

/** Dial pad layout rules, kept free of Compose so they can be unit tested. */
object DialPad {
    /** Digit and its letters, row by row. Keys without letters still get a (blank) letters line on screen. */
    val ROWS: List<List<Pair<String, String>>> = listOf(
        listOf("1" to "", "2" to "ABC", "3" to "DEF"),
        listOf("4" to "GHI", "5" to "JKL", "6" to "MNO"),
        listOf("7" to "PQRS", "8" to "TUV", "9" to "WXYZ"),
        listOf("*" to "", "0" to "+", "#" to ""),
    )

    const val MAX_KEY_DP = 72f
    const val MIN_KEY_DP = 48f
    const val GAP_DP = 12f

    /** Key size for one column's width: as large as fits (up to 72dp), so narrow or zoomed screens keep an even grid. */
    fun keySize(columnWidthDp: Float): Float = (columnWidthDp - GAP_DP).coerceIn(MIN_KEY_DP, MAX_KEY_DP)
}
